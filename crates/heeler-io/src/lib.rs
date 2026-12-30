//! Image decode/encode at the engine boundary.
//!
//! Decoding brings JPEG/PNG/TIFF into the engine's working representation:
//! linear RGBA f32 (`ImageBuf`). Non-RAW files without an embedded profile
//! are assumed sRGB. Matrix/TRC ICC input profiles are converted once at
//! ingestion; RAW development retains its existing output-space contract.

use std::io::Cursor;
use std::path::Path;

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder, ImageFormat, ImageReader};

use heeler_engine::ImageBuf;
use heeler_engine::memory::{self, Job, MemoryError};
use image::ImageDecoder;

pub mod exif;
pub mod metadata;
pub mod panasonic_tags;
pub use metadata::{read_all_metadata, MetaEntry};
pub use exif::{
    embed_jpeg_exif, embed_jpeg_xmp, embed_png_exif, embed_png_xmp, read_exif, write_exif_tiff,
    xmp_extent, ExifExportOptions, xmp_keywords_packet, XmpPacket, Exif, EXIF_READER_VERSION,
    RENDERED_XMP,
};
pub mod resolution;
pub use resolution::{set_jpeg_dpi, set_png_dpi, set_webp_dpi, DEFAULT_DPI};

pub mod icc;
pub mod output_space;
mod fast_jpeg;
pub use fast_jpeg::{encode_jpeg_fast, encode_jpeg_fast_in};
pub mod input_color;
pub use icc::srgb_profile;
pub use output_space::OutputSpace;

pub mod sidecar;
pub use sidecar::{read_sidecar, write_sidecar, Sidecar, TakeNote};

pub mod bake;
pub mod band_sink;
mod raw_tiff;
pub use bake::{
    baked_exposure, encode_baked_dng, encode_dng, encode_dng_with_xmp, encode_tiff16, encode_tiff16_export, encode_tiff16_export_in,
    TiffExportOptions, FloatTiffOptions, encode_tiff16_display_untagged, encode_tiff16_grey, encode_tiff16_layer, encode_tiff16_layer_display,
    encode_tiff32f, encode_tiff32f_grey,
    encode_tiff32f_layer, linear_headroom,
};

pub mod heic;
pub mod lens_warp;
pub mod lensdb;
pub use heic::{decode_heif, is_heif};

pub mod raw_preview;
pub use raw_preview::{extract_raw_preview, media_orientation, raw_orientation};

pub mod dng_jxl;
/// The rendering a phone's DNG carries beside its pixels: baseline
/// exposure, the gain table map and the tone curve.
pub mod dng_gain;
/// OpenEXR: the beauty layer today, the render passes behind it next
///.
pub mod exr_passes;
/// Multi-page TIFF: the IFD walk and the per-page decode behind the
/// File node's layer param (26.3 Phase 6).
pub mod tiff_pages;
pub use dng_jxl::{decode_jxl_dng, decode_jxl_dng_with, is_jxl_dng, largest_frame};

#[derive(Debug, thiserror::Error)]
pub enum IoError {
    #[error("{0}")]
    Memory(#[from] MemoryError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("image decode/encode failed: {0}")]
    Image(#[from] image::ImageError),
    #[error("unsupported or unrecognized image format")]
    UnsupportedFormat,
    /// A format we recognize and still cannot read, with the reason. The
    /// difference from `UnsupportedFormat` matters to the user: "this is
    /// not an image" and "this is a JPEG XL DNG whose tiles I could not
    /// parse" deserve different answers.
    #[error("unsupported: {0}")]
    Unsupported(String),
    /// The file is not there, in one spelling on every platform.
    ///
    /// macOS says "No such file or directory (os error 2)". Windows says
    /// "The system cannot find the file specified. (os error 2)" when the
    /// file is gone and "the path specified. (os error 3)" when its folder
    /// went with it. The app's has-it-moved check (previewretry.ts) reads
    /// these words, so the spelling is settled here once rather than
    /// matched three ways there.
    #[error("io error: no such file or directory")]
    Missing,
    /// Any of the above, with the file it was about.
    ///
    /// The owner, reading `io error: No such file or directory (os error
    /// 2)` in the console: "What file? I don't know where to look to
    /// even understand how to fix this. It should show me the expected
    /// file path." He is right, and the fix belongs here rather than in
    /// the message he happened to be reading. By the time a failure
    /// reaches the app it has crossed the decoder, the source cache, the
    /// render command and the IPC boundary, and every one of those has
    /// thrown the path away; this crate is the last place that still has
    /// it. Naming it here answers the preview, the exporter, the
    /// thumbnail queue, the batch runner and the headless renderer at
    /// once.
    ///
    /// The path goes LAST so the sentence still reads as a sentence when
    /// a caller appends it to a line of its own, and so the part worth
    /// copying is at the end where it is easy to select.
    #[error("{source}: {path}")]
    At {
        path: String,
        #[source]
        source: Box<IoError>,
    },
}

/// Names the file in whatever went wrong with it.
///
/// Idempotent: a decoder that already named the file keeps its own
/// answer rather than collecting a second copy of the path.
fn naming(path: &Path, e: IoError) -> IoError {
    match e {
        IoError::At { .. } => e,
        IoError::Io(io) if io.kind() == std::io::ErrorKind::NotFound => {
            IoError::At { path: path.display().to_string(), source: Box::new(IoError::Missing) }
        }
        other => IoError::At { path: path.display().to_string(), source: Box::new(other) },
    }
}

/// sRGB electro-optical transfer function (IEC 61966-2-1).
pub fn srgb_to_linear(c: f32) -> f32 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

pub fn linear_to_srgb(c: f32) -> f32 {
    if c <= 0.0031308 {
        12.92 * c
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    }
}

/// A linear sample as the 8-bit sRGB code every encoder writes: the
/// transfer, clamped to 0..1, rounded to the nearest of 256 steps.
/// Written out as arithmetic, this is the one definition; srgb_u8 is
/// the same function read from a table.
#[inline]
fn srgb_u8_direct(v: f32) -> u8 {
    (linear_to_srgb(v).clamp(0.0, 1.0) * 255.0 + 0.5) as u8
}

/// The table's buckets: one per run of 2^14 float bit patterns below
/// 1.0, which is 512 buckets to every doubling of the value. The sRGB
/// curve rises less than a quarter of a code across any of them, so a
/// bucket holds at most one step: its code where it begins, and the
/// first value of the bucket that takes the next code.
const SRGB_LUT_SHIFT: u32 = 14;
const SRGB_LUT_LEN: usize = (0x3F80_0000u32 >> SRGB_LUT_SHIFT) as usize;

struct SrgbLut {
    base: Vec<u8>,
    step: Vec<f32>,
}

fn srgb_lut() -> &'static SrgbLut {
    static LUT: std::sync::OnceLock<SrgbLut> = std::sync::OnceLock::new();
    LUT.get_or_init(|| {
        let mut base = vec![0u8; SRGB_LUT_LEN];
        let mut step = vec![f32::INFINITY; SRGB_LUT_LEN];
        for b in 0..SRGB_LUT_LEN {
            let lo = (b as u32) << SRGB_LUT_SHIFT;
            let hi = lo + (1 << SRGB_LUT_SHIFT) - 1;
            let at_lo = srgb_u8_direct(f32::from_bits(lo));
            base[b] = at_lo;
            if srgb_u8_direct(f32::from_bits(hi)) > at_lo {
                // The first bit pattern past the step, by bisection.
                let (mut below, mut above) = (lo, hi);
                while above - below > 1 {
                    let mid = below + (above - below) / 2;
                    if srgb_u8_direct(f32::from_bits(mid)) > at_lo {
                        above = mid;
                    } else {
                        below = mid;
                    }
                }
                step[b] = f32::from_bits(above);
            }
        }
        SrgbLut { base, step }
    })
}

/// srgb_u8_direct, read from a table: the same code for every f32 (a
/// test walks all of them below 1.0), without a power per channel.
/// Every frame the viewer is sent paid three of those per pixel, about
/// half of a gesture frame's encode, and a slider drag is a stream of
/// those frames (a tester, 2026-09-30: "I do get a bit of jitter/lag
/// on the sliders").
#[inline]
pub fn srgb_u8(v: f32) -> u8 {
    // Zero, negatives and NaN all encode to 0; 1.0 and past it to 255.
    if !(v > 0.0) {
        return 0;
    }
    if v >= 1.0 {
        return 255;
    }
    let lut = srgb_lut();
    let b = (v.to_bits() >> SRGB_LUT_SHIFT) as usize;
    lut.base[b] + (v >= lut.step[b]) as u8
}

/// Decodes JPEG/PNG/TIFF bytes into a linear working-space buffer.
/// Handles 8- and 16-bit sources via the f32 conversion path.
pub fn decode_bytes(bytes: &[u8]) -> Result<ImageBuf, IoError> {
    decode_samples(bytes, true, 1)
}

/// decode_bytes turned by an EXIF orientation (1..8) as it converts:
/// each sample goes straight to the place apply_orientation would move
/// it to, so the frame is never held twice. The same pixels as
/// apply_orientation(decode_bytes(bytes), orientation), since everything
/// the conversion does after placing a sample works on that pixel alone;
/// a 48 MP portrait frame turned afterwards held a second 744 MiB frame.
pub fn decode_bytes_oriented(bytes: &[u8], orientation: u16) -> Result<ImageBuf, IoError> {
    decode_samples(bytes, true, orientation)
}

fn decode_samples(bytes: &[u8], linearize: bool, orientation: u16) -> Result<ImageBuf, IoError> {
    // An EXR is scene-linear already and its color may sit under a layer
    // name the image crate cannot see; both reasons for its own reader.
    if exr_passes::is_exr(bytes) {
        return exr_passes::decode_beauty(bytes);
    }
    let kept = keep_samples(bytes, linearize, orientation, true)?;
    let (_, h) = kept.size();
    kept.make_rows(0, h)
}

/// A frame's samples as its decoder hands them over, the file's turn and
/// the conversion to the working space read once, from which any run of
/// the frame's rows is made: a pixel at a time, so each run is the whole
/// frame's decode to the bit (decode_samples is all its rows). Kept, a
/// JPEG holds 3 bytes a pixel where its decode holds 16.
pub(crate) struct KeptSamples {
    decoded: Vec<u8>,
    w: usize,
    h: usize,
    channels: usize,
    sample_bytes: usize,
    orientation: u16,
    conversion: Option<input_color::Conversion>,
    gain: f32,
}

/// `bytes`' samples kept (see KeptSamples); `whole` asks admission for
/// the f32 frame they become as well, for a decode of all its rows.
fn keep_samples(bytes: &[u8], linearize: bool, orientation: u16, whole: bool) -> Result<KeptSamples, IoError> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()
        .map_err(|_| IoError::UnsupportedFormat)?;
    let mut limits = image::Limits::no_limits();
    limits.max_alloc = Some(memory::available_to_job() as u64);
    reader.limits(limits.clone());
    let mut decoder = reader.into_decoder().map_err(|e| match e {
        image::ImageError::Limits(_) => IoError::Memory(MemoryError::Allocation("image decoder".into())),
        other => IoError::Image(other),
    })?;
    let (w, h) = decoder.dimensions();
    let color = decoder.color_type();
    let channels = color.channel_count() as usize;
    let sample_bytes = color.bytes_per_pixel() as usize / channels;
    let count = memory::bytes(w as usize, h as usize, channels, sample_bytes)?;
    // What a decode holds at once: the file, the decoder's samples, the
    // f32 frame they convert into (turned as it converts, so never held
    // twice), and room for the decoder's own buffers: a progressive
    // JPEG's coefficients (6 bytes a pixel at 4:4:4) or an interlaced
    // PNG's pass, as large as the samples. Measured at 19 bytes a pixel
    // beside the file for a JPEG, 20 for an 8-bit PNG, 22 for a 16-bit
    // TIFF and 24 for a 16-bit PNG (tests/export_peak.rs in heeler-engine);
    // 48 was asked of every format, which at 48 MP was 2234 MiB for a
    // decode that holds about 900.
    let room = count.max(memory::bytes(w as usize, h as usize, 1, 8)?);
    let frame = if whole { memory::bytes(w as usize, h as usize, 4, 4)? } else { 0 };
    let needed = memory::sum([bytes.len(), count, frame, room])?;
    let _job = Job::admit(needed, "image decode, conversion and orientation")?;
    limits.max_alloc = Some(needed as u64);
    decoder.set_limits(limits)?;
    if decoder.total_bytes() != count as u64 { return Err(IoError::UnsupportedFormat); }
    let mut decoded = memory::vector(count, 0u8, "decoded samples")?;
    let profile = if !linearize { Ok(None) }
        else if matches!(bytes.get(..2), Some(b"II" | b"MM")) { input_color::tiff_profile(&mut Cursor::new(bytes)) }
        else if bytes.starts_with(&[255,216]) { input_color::jpeg_profile(&mut Cursor::new(bytes)) }
        else {
            let extracted = decoder.icc_profile().map_err(|_| "cannot extract embedded ICC profile");
            if matches!(&extracted, Ok(None)) && bytes.starts_with(b"\x89PNG") && input_color::png_has_icc(&mut Cursor::new(bytes)).unwrap_or(false) {
                Err("cannot read embedded PNG ICC profile")
            } else { extracted }
        };
    decoder.read_image(&mut decoded)?;
    let (w, h) = (w as usize, h as usize);
    // apply_orientation's turn: 5 to 8 swap the sides.
    let orientation = if (1..=8).contains(&orientation) { orientation } else { 1 };
    // Float samples are scene-linear by convention in every tool that
    // writes them, Heeler's own 32-bit TIFF included; sending them
    // through the sRGB decode turned 0.5 into 0.21 and 2.0 into 4.95 on
    // the way back in (review, 2026-09-20). An integer file keeps its
    // transfer.
    let conversion = (linearize && sample_bytes != 4).then(|| input_color::ingest_plan(profile.as_ref().map(|p| p.as_deref()).map_err(|e| *e)));
    Ok(KeptSamples { decoded, w, h, channels, sample_bytes, orientation, conversion, gain: 1.0 })
}

impl KeptSamples {
    /// The frame's width and height, turned.
    pub(crate) fn size(&self) -> (usize, usize) {
        if matches!(self.orientation, 5 | 6 | 7 | 8) { (self.h, self.w) } else { (self.w, self.h) }
    }

    /// The bytes it keeps.
    pub(crate) fn bytes(&self) -> usize {
        self.decoded.len()
    }

    /// Rows `y0..y1` of the turned frame, f32 RGBA in the working space.
    pub(crate) fn make_rows(&self, y0: usize, y1: usize) -> Result<ImageBuf, IoError> {
        use rayon::prelude::*;
        let (ow, _) = self.size();
        let (w, h, channels, sample_bytes) = (self.w, self.h, self.channels, self.sample_bytes);
        let stride = channels * sample_bytes;
        let mut out = ImageBuf::try_new(ow, y1 - y0)?;
        let convert = |dest: &mut [f32], pixel: &[u8]| {
            let sample = |c: usize| -> f32 {
                let at = c * sample_bytes;
                match sample_bytes {
                    1 => pixel[at] as f32 / 255.0,
                    2 => u16::from_ne_bytes(pixel[at..at + 2].try_into().unwrap()) as f32 / 65535.0,
                    4 => f32::from_ne_bytes(pixel[at..at + 4].try_into().unwrap()),
                    _ => unreachable!("image crate sample type"),
                }
            };
            if channels < 3 { dest[..3].fill(sample(0)); }
            else { for c in 0..3 { dest[c] = sample(c); } }
            dest[3] = if channels == 2 || channels == 4 { sample(channels - 1) } else { 1.0 };
        };
        // Each turned pixel from the sample the turn put there.
        out.data.par_chunks_mut(ow * 4).enumerate().for_each(|(r, row)| {
            let ny = y0 + r;
            for (nx, dest) in row.chunks_exact_mut(4).enumerate() {
                let (x, y) = unoriented(self.orientation, nx, ny, w, h);
                let at = (y * w + x) * stride;
                convert(dest, &self.decoded[at..at + stride]);
            }
        });
        if let Some(c) = &self.conversion {
            c.apply(&mut out);
        }
        if self.gain != 1.0 {
            for px in out.data.chunks_exact_mut(4) {
                px[0] *= self.gain;
                px[1] *= self.gain;
                px[2] *= self.gain;
            }
        }
        Ok(out)
    }
}

/// Where turned pixel (nx, ny) of a `w` by `h` frame's samples came
/// from: oriented's inverse.
fn unoriented(orientation: u16, nx: usize, ny: usize, w: usize, h: usize) -> (usize, usize) {
    match orientation {
        2 => (w - 1 - nx, ny),
        3 => (w - 1 - nx, h - 1 - ny),
        4 => (nx, h - 1 - ny),
        5 => (ny, nx),
        6 => (ny, h - 1 - nx),
        7 => (w - 1 - ny, h - 1 - nx),
        8 => (w - 1 - ny, nx),
        _ => (nx, ny),
    }
}

/// Fallible file read with admission before reserving from the file length.
fn read_image(path: &Path) -> Result<Vec<u8>, IoError> {
    use std::io::Read;
    let file = std::fs::File::open(path)?;
    let len = usize::try_from(file.metadata()?.len()).map_err(|_| MemoryError::Geometry("image file".into()))?;
    let _job = Job::admit(memory::bytes(len, 1, 1, 1)?, "image file bytes")?;
    let mut bytes = memory::vector(len, 0u8, "image file bytes")?;
    file.take(len as u64).read_exact(&mut bytes)?;
    Ok(bytes)
}

/// Header-only sizing for recipes retaining several decoded members.
/// Unknown formats remain subject to their decoder's own header admission.
pub struct DecodeEstimate { pub retained: usize, pub workspace: usize, pub width: usize, pub height: usize, pub encoded: usize }
impl DecodeEstimate {
    pub fn preview(&self, edge: usize) -> Result<(usize, usize), MemoryError> {
        let k = (edge as f64 / self.width.max(self.height).max(1) as f64).min(1.0);
        let output = memory::bytes((self.width as f64 * k).ceil() as usize, (self.height as f64 * k).ceil() as usize, 4, 4)?;
        // Native decoder storage plus the reduced conversion buffer. A decoder
        // needing more grows the same job, with earlier members still charged.
        Ok((output, memory::sum([self.retained, output, self.encoded, self.encoded])?))
    }
}
/// A header probe never needs more than the first few bytes of a JPEG or
/// PNG, or the first directory of a TIFF. The cap is generous so a RAW
/// wrapper's front matter still fits; a prefix that yields no dimensions
/// (a TIFF directory parked at the file's end) falls back to the full
/// read the probe used to start with.
const PROBE_PREFIX: usize = 8 * 1024 * 1024;

/// `prefix` says the bytes are a capped front of the file rather than the
/// whole of it. On a prefix, a RAW answers through the develop or not at all:
/// the standard readers see a TIFF-based RAW's first directory, which on
/// many cameras is a thumbnail, and a probe that reports 160 by 120 for a
/// 24 megapixel frame admits a stack it cannot hold. The whole file keeps
/// the fallback chain the probe always had.
fn estimate_from(bytes: &[u8], file_len: usize, raw_ext: bool, prefix: bool) -> Result<Option<DecodeEstimate>, IoError> {
    #[cfg(feature = "raw")]
    let raw = if raw_ext { heeler_raw::dimensions(bytes).ok() } else { None };
    #[cfg(not(feature = "raw"))]
    let raw: Option<(usize, usize)> = None;
    if raw.is_none() && raw_ext && prefix {
        return Ok(None);
    }
    let dims = raw.or_else(|| source_dimensions(bytes).map(|(w, h)| (w as usize, h as usize)));
    let Some((w, h)) = dims else { return Ok(None); };
    // Small pictures still need codec tables, metadata and inflate storage.
    // (A GoPro GPR was once developed from a rewritten copy, two bytes a
    // pixel more; the Rust develop reads its tile in place.)
    // A RAW's demosaic runs across the cores, a tile buffer a worker,
    // which the develop's own admission counts too.
    #[cfg(feature = "raw")]
    let workers = if raw.is_some() { heeler_raw::demosaic_extra_bytes(bytes) } else { 0 };
    #[cfg(not(feature = "raw"))]
    let workers = 0;
    Ok(Some(DecodeEstimate { width: w, height: h, encoded: file_len, retained: memory::bytes(w, h, 1, 16)?, workspace: memory::sum([memory::bytes(w, h, 1, 32)?, file_len, 64 << 10, workers])? }))
}

/// A RAW's sizing from the front of its file: the develop's parsers take
/// the whole file, and refuse one whose image data lies past the bytes
/// they are given, so the front is laid in a buffer of the file's length
/// whose rest the system hands over as zero pages, never written and so
/// never made resident. The header answers from the front, as it does
/// from the file; one that needs more than the front answers nothing,
/// and the probe reads the whole file as before.
#[cfg(feature = "raw")]
fn estimate_from_front(front: &[u8], file_len: usize) -> Result<Option<DecodeEstimate>, IoError> {
    let _job = Job::admit(memory::bytes(file_len, 1, 1, 1)?, "image header bytes")?;
    let mut padded = zeroed(file_len)?;
    padded[..front.len()].copy_from_slice(front);
    estimate_from(&padded, file_len, true, true)
}

/// `len` zero bytes, taken zeroed from the allocator (not written here),
/// or a memory refusal.
#[cfg(feature = "raw")]
fn zeroed(len: usize) -> Result<Vec<u8>, IoError> {
    let layout = std::alloc::Layout::array::<u8>(len.max(1)).map_err(|_| MemoryError::Geometry("image file".into()))?;
    // SAFETY: the layout is non-zero; a null pointer is a refusal, and a
    // pointer from alloc_zeroed holds `len` initialized zero bytes, owned
    // by the Vec from here, with the global allocator's layout.
    unsafe {
        let p = std::alloc::alloc_zeroed(layout);
        if p.is_null() {
            return Err(MemoryError::Allocation("image header bytes".into()).into());
        }
        Ok(Vec::from_raw_parts(p, len, len.max(1)))
    }
}

/// Header-only sizing for admission. Reads a capped prefix rather than
/// the whole file: every probed member of a stack or panorama is read
/// AGAIN at decode, and the full read here was a stall before the first
/// progress message, on top of paying the admission for bytes the probe
/// never looks at (a 40 MB member refused against a tight budget, when
/// its dimensions sat in the first kilobytes).
pub fn probe_memory(path: &Path) -> Result<Option<DecodeEstimate>, IoError> {
    use std::io::Read;
    at_boundary(path, || {
        let attempt = (|| -> Result<Option<DecodeEstimate>, IoError> {
            let file = std::fs::File::open(path)?;
            let file_len = usize::try_from(file.metadata()?.len()).map_err(|_| MemoryError::Geometry("image file".into()))?;
            let prefix_len = file_len.min(PROBE_PREFIX);
            let probed = {
                // Admit before reserving: memory::vector charges against
                // the active job's ceiling, and the boundary admitted zero.
                let _job = Job::admit(memory::bytes(prefix_len, 1, 1, 1)?, "image header bytes")?;
                let mut prefix = memory::vector(prefix_len, 0u8, "image header bytes")?;
                file.take(prefix_len as u64).read_exact(&mut prefix)?;
                let probed = estimate_from(&prefix, file_len, is_raw_path(path), prefix_len < file_len)?;
                #[cfg(feature = "raw")]
                let probed = match probed {
                    None if is_raw_path(path) && prefix_len < file_len => estimate_from_front(&prefix, file_len)?,
                    found => found,
                };
                probed
            };
            if probed.is_some() || prefix_len >= file_len {
                return Ok(probed);
            }
            // Dimensions parked past the prefix (a TIFF whose directory
            // sits at the file's end) still get the full read from before.
            let bytes = read_image(path)?;
            estimate_from(&bytes, file_len, is_raw_file(path, &bytes), false)
        })();
        // A member that vanished or will not read is unknown, not an
        // error: stack and panorama discovery list it as missing rather
        // than fail the whole set. Only a memory refusal stays an error.
        match attempt {
            Err(e) if memory::is_refusal(&e.to_string()) => Err(e),
            Err(_) => Ok(None),
            Ok(v) => Ok(v),
        }
    })
}

fn at_boundary<T>(path: &Path, f: impl FnOnce() -> Result<T, IoError>) -> Result<T, IoError> {
    let result = memory::catch(|| {
        let _job = Job::admit(0, "image work")?;
        input_color::named(path, f)
    }).map_err(IoError::from).and_then(|v| v);
    result.map_err(|e| naming(path, e))
}


pub fn decode_file(path: &Path) -> Result<ImageBuf, IoError> {
    at_boundary(path, || read_image(path).and_then(|b| decode_bytes(&b)))
}

/// Extensions handed to the RAW develop (heeler-raw). Every entry
/// developed in the sample corpus; what is not here either failed
/// there outright (X3F is Foveon, ARI, LRI, CAM) or was never seen.
/// GoPro's GPR goes to the develop too, which decodes its VC-5 tile. The
/// catalog must index each of these too, and a test below holds the two
/// lists together.
const RAW_EXTENSIONS: &[&str] = &[
    "dng", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "pef", "srw",
    "3fr", "iiq", "erf",
    // Canon CIFF, Leica and Panasonic compacts (.rwl, and the older .raw),
    // Olympus high-res originals, Hasselblad, Minolta, Kodak, Leaf,
    // Mamiya, Sony pixel-shift composites, Sinar, Minolta RD175. A .raw
    // from an action camera or a Pi the develop does not know says so
    // (unread_raw), or trips the noise gate and says that.
    "crw", "rwl", "raw", "ori", "fff", "mrw", "kdc", "dcr", "mos", "mef", "arq", "sti", "mdc",
    // GoPro HERO5 on and Fusion: a DNG with a VC-5 tile (heeler-raw's gpr.rs).
    "gpr",
];

/// Whether the loader develops this file as a RAW: an extension
/// in RAW_EXTENSIONS, or a .tif that is a camera's raw (src/raw_tiff.rs:
/// Kodak DCS, Canon EOS-1D and D2000, Phase One backs), whose first
/// image is only its thumbnail. The answer for a .tif is kept per file.
pub fn is_raw_path(path: &Path) -> bool {
    is_raw_extension(path) || (is_tiff_extension(path) && raw_tiff::at(path, None))
}

/// is_raw_path for a caller already holding the file's bytes.
pub fn is_raw_file(path: &Path, bytes: &[u8]) -> bool {
    is_raw_extension(path) || (is_tiff_extension(path) && raw_tiff::at(path, Some(bytes)))
}

fn is_tiff_extension(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("tif") || e.eq_ignore_ascii_case("tiff"))
}

/// Whether the extension is one the RAW develop is asked for. Public so the
/// support-matrix probe (examples/rawmatrix.rs) can report the same
/// answer the loader gives, next to what the catalog will index.
pub fn is_raw_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| RAW_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// The develop's output is already linear (gamma 1.0, no auto-brighten),
/// sRGB primaries: straight normalization, no transfer function.
#[cfg(feature = "raw")]
fn sensor_to_imagebuf(s: heeler_raw::SensorImage) -> ImageBuf {
    // The RGBA image beside the develop's samples, admitted here: the
    // develop admits only what it holds itself (LibRaw's admission once
    // covered this too, at 48 bytes a sensor pixel).
    let _job = memory::or_unwind(memory::bytes(s.width, s.height, 4, 4).and_then(|rgba| memory::sum([rgba, s.rgb.len() * 2])).and_then(|n| Job::admit(n, "RAW develop's RGBA image")));
    let mut out = ImageBuf::new(s.width, s.height);
    // headroom is 1.0 for plain clips; with highlight reconstruction
    // it restores the scale the develop withheld, so exposure holds still
    // across modes and reconstructed super-whites come through above
    // 1.0 for the tone profile's shoulder to roll off.
    let gain = s.headroom.max(1.0);
    for px in 0..s.width * s.height {
        let i = px * 3;
        let o = px * 4;
        out.data[o] = s.rgb[i] as f32 / 65535.0 * gain;
        out.data[o + 1] = s.rgb[i + 1] as f32 / 65535.0 * gain;
        out.data[o + 2] = s.rgb[i + 2] as f32 / 65535.0 * gain;
        out.data[o + 3] = 1.0;
    }
    if s.wide {
        wide_to_rec709(&mut out);
    }
    out
}

/// A wide develop's picture (Rec. 2020 primaries) as the Rec. 709
/// numbers every picture outside a graph is in, unclamped: a color sRGB
/// cannot hold has a channel below zero, which the photograph's Rec. 2020
/// working space takes back whole where the graph begins.
#[cfg(feature = "raw")]
fn wide_to_rec709(img: &mut ImageBuf) {
    heeler_engine::Space::Rec2020.leave(img, false);
}

/// A full-size develop with Highlights at Blend: the Clip develop's
/// detail everywhere the sensor did not clip, Blend's recovered
/// highlights where it did. LibRaw scales the mosaic for Blend before it
/// demosaics, and its standard (AHD) demosaic decides edges differently
/// at that scale, so a plain Blend develop changed fine texture well
/// below white (up to 0.15 in a channel on the clipped-sky fixture; the
/// 26.5.1 review of the Blend default). So the Clip develop runs first;
/// a frame with nothing at white is that develop exactly, and a frame
/// with clipping takes a second, Blend develop only in and around the
/// clipped areas, feathered so no seam shows. Half-size develops skip
/// AHD and differ from Clip by under a ten-thousandth, so they take
/// Blend directly; so does every mode but Blend.
#[cfg(feature = "raw")]
fn develop_full(bytes: &[u8], dev: heeler_raw::DevelopOpts) -> Result<(ImageBuf, bool), heeler_raw::RawError> {
    if dev.highlight != 2 || dev.half_size {
        let sensor = heeler_raw::decode_sensor_with(bytes, dev)?;
        let sensor_data = sensor.sensor_data;
        return Ok((sensor_to_imagebuf(sensor), sensor_data));
    }
    let (clip, blend) = clip_and_blend(bytes, dev)?;
    let sensor_data = clip.sensor_data;
    let Some((weight, blend)) = blend else {
        return Ok((sensor_to_imagebuf(clip), sensor_data));
    };
    if (blend.width, blend.height) != (clip.width, clip.height) || blend.wide != clip.wide {
        return Ok((sensor_to_imagebuf(clip), sensor_data));
    }
    let gain = blend.headroom.max(1.0);
    let mut out = ImageBuf::new(clip.width, clip.height);
    for px in 0..clip.width * clip.height {
        let (i, o) = (px * 3, px * 4);
        let w = weight[px] as f32 / 255.0;
        for c in 0..3 {
            let kept = clip.rgb[i + c] as f32 / 65535.0;
            out.data[o + c] = if w == 0.0 { kept } else { kept + (blend.rgb[i + c] as f32 / 65535.0 * gain - kept) * w };
        }
        out.data[o + 3] = 1.0;
    }
    if clip.wide {
        wide_to_rec709(&mut out);
    }
    Ok((out, sensor_data))
}

/// The Clip develop and, where it reached white (clipped_weight), the
/// Blend develop with that weight. The two run at the same time when the
/// budget holds both: Blend on a second LibRaw handle beside Clip, in a
/// slice of one job for the pair (Job::worker), stopped at its next stage
/// when Clip finds nothing clipped. Each develop is the one it would be
/// alone, so the result is the same to the bit; a Blend develop that did
/// not finish beside Clip (refused, failed) runs after it, as one did
/// before, and so do both when the pair does not fit.
#[cfg(feature = "raw")]
fn clip_and_blend(bytes: &[u8], dev: heeler_raw::DevelopOpts) -> Result<(heeler_raw::SensorImage, Option<(Vec<u8>, heeler_raw::SensorImage)>), heeler_raw::RawError> {
    use std::sync::atomic::{AtomicBool, Ordering};
    let clip_opts = heeler_raw::DevelopOpts { highlight: 0, ..dev };
    let one = heeler_raw::develop_bytes(bytes, dev).ok();
    let pair = one.and_then(|one| memory::sum([one, one]).ok()).and_then(|two| Job::admit(two, "RAW Clip and Blend develops").ok());
    let (clip, beside) = match (pair, one) {
        (Some(pair), Some(one)) => {
            let worker = pair.worker(one);
            let stop = AtomicBool::new(false);
            let (clip, blend) = std::thread::scope(|s| {
                let blend = s.spawn(|| worker.run(|| heeler_raw::decode_sensor_until(bytes, dev, &stop)));
                let clip = heeler_raw::decode_sensor_with(bytes, clip_opts).map(|c| {
                    let weight = clipped_weight(&c);
                    (c, weight)
                });
                if !matches!(clip, Ok((_, Some(_)))) {
                    stop.store(true, Ordering::Relaxed);
                }
                (clip, blend.join().ok().and_then(|b| b.ok()))
            });
            drop(worker);
            drop(pair);
            (clip?, blend)
        }
        _ => {
            let clip = heeler_raw::decode_sensor_with(bytes, clip_opts)?;
            let weight = clipped_weight(&clip);
            ((clip, weight), None)
        }
    };
    let (clip, weight) = clip;
    let Some(weight) = weight else { return Ok((clip, None)) };
    // The Clip develop waits as its compact samples and the mask a byte a
    // pixel, so a second develop after it fits a stack frame's slice.
    let blend = match beside {
        Some(blend) => blend,
        None => heeler_raw::decode_sensor_with(bytes, dev)?,
    };
    Ok((clip, Some((weight, blend))))
}

/// Where a Clip develop reached white, as Blend's weight a byte a pixel:
/// 255 on and within four pixels of a clipped pixel, falling to 0 over
/// the next six, 0 everywhere else. None when the frame has too little
/// at white to matter (a few hot pixels), which keeps the Clip develop.
#[cfg(feature = "raw")]
fn clipped_weight(s: &heeler_raw::SensorImage) -> Option<Vec<u8>> {
    const AT_WHITE: u16 = (0.98 * 65535.0) as u16;
    const GROW: usize = 4;
    const FEATHER: usize = 3;
    let (w, h) = (s.width, s.height);
    let clipped: Vec<bool> = s.rgb.chunks_exact(3).map(|p| p[0].max(p[1]).max(p[2]) >= AT_WHITE).collect();
    if clipped.iter().filter(|c| **c).count() < 64 {
        return None;
    }
    // Grow the clipped areas by GROW (a separable max), then soften the
    // edge by a box of radius FEATHER: inside the grown area's core the
    // weight is full, so every clipped pixel takes Blend whole.
    let grow = |src: &[bool], horizontal: bool| -> Vec<bool> {
        let mut out = vec![false; w * h];
        for y in 0..h {
            for x in 0..w {
                if !src[y * w + x] {
                    continue;
                }
                if horizontal {
                    for xx in x.saturating_sub(GROW)..=(x + GROW).min(w - 1) {
                        out[y * w + xx] = true;
                    }
                } else {
                    for yy in y.saturating_sub(GROW)..=(y + GROW).min(h - 1) {
                        out[yy * w + x] = true;
                    }
                }
            }
        }
        out
    };
    let grown = grow(&grow(&clipped, true), false);
    let box1 = |src: &[f32], horizontal: bool| -> Vec<f32> {
        let mut out = vec![0f32; w * h];
        let n = (2 * FEATHER + 1) as f32;
        for y in 0..h {
            for x in 0..w {
                let mut sum = 0.0;
                for d in 0..=2 * FEATHER {
                    let (xx, yy) = if horizontal {
                        ((x + d).saturating_sub(FEATHER).min(w - 1), y)
                    } else {
                        (x, (y + d).saturating_sub(FEATHER).min(h - 1))
                    };
                    sum += src[yy * w + xx];
                }
                out[y * w + x] = sum / n;
            }
        }
        out
    };
    let soft = box1(&box1(&grown.iter().map(|g| if *g { 1.0 } else { 0.0 }).collect::<Vec<f32>>(), true), false);
    Some(soft.iter().map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8).collect())
}

/// Decodes any supported file. RAW files go through the sensor-level
/// develop when the `raw` feature is on; a file the develop declines
/// says why, and one whose container it does not know falls back to the
/// standard decoders and the embedded JPEG preview.
pub fn decode_any(path: &Path) -> Result<ImageBuf, IoError> {
    decode_any_with(path, RawSourceOpts::default())
}

/// The pure-Rust decode path (rawler), the candidate to
/// replace the vendored LibRaw as primary. Same contract as the LibRaw
/// path: scene-linear, sRGB primaries, orientation applied. Evidence
/// first: behind the `rawler` feature, chosen at runtime only by
/// HEELER_DECODER=rawler, and the default flips only when the rawdiff
/// harness says the quality holds across the real library.
#[cfg(feature = "rawler")]
pub fn decode_rawler(path: &Path, bytes: &[u8]) -> Option<ImageBuf> {
    use rawler::imgop::develop::{Intermediate, ProcessingStep, RawDevelop};
    let _input = memory::or_unwind(Job::admit(memory::or_unwind(memory::bytes(bytes.len(), 2, 1, 1)), "RAW header input"));
    let probe = rawler::rawsource::RawSource::new_from_slice(bytes);
    let header = rawler::decode_dummy(&probe).ok()?;
    let needed = memory::or_unwind(memory::bytes(header.width, header.height, 1, 64));
    let _job = memory::or_unwind(Job::admit(needed, "RAW decode and develop"));
    let raw = rawler::decode_file(path).ok()?;

    let dev = RawDevelop {
        steps: vec![
            ProcessingStep::Rescale,
            ProcessingStep::Demosaic,
            ProcessingStep::CropActiveArea,
            ProcessingStep::WhiteBalance,
            ProcessingStep::Calibrate,
            ProcessingStep::CropDefault,
            // Deliberately no SRgb step: it applies gamma, and this
            // pipeline stays scene-linear until encode.
        ],
    };
    let developed = dev.develop_intermediate(&raw).ok()?;
    let Intermediate::ThreeColor(px) = developed else {
        return None;
    };
    let dim = px.dim();
    let flat = px.flatten();
    let mut img = ImageBuf::new(dim.w, dim.h);
    for p in 0..dim.w * dim.h {
        img.data[p * 4] = flat[p * 3];
        img.data[p * 4 + 1] = flat[p * 3 + 1];
        img.data[p * 4 + 2] = flat[p * 3 + 2];
        img.data[p * 4 + 3] = 1.0;
    }
    Some(apply_orientation(img, raw_orientation(bytes)))
}

/// Whether the runtime asked for the rawler path.
#[cfg(feature = "rawler")]
fn rawler_selected() -> bool {
    std::env::var("HEELER_DECODER").is_ok_and(|v| v.eq_ignore_ascii_case("rawler"))
}

/// Export-quality decode honoring the source node's develop toggles.
pub fn decode_any_with(path: &Path, opts: RawSourceOpts) -> Result<ImageBuf, IoError> {
    at_boundary(path, || decode_any_inner(path, opts, Pixels::AsTheFileRenders))
}

/// decode_any_with's photograph kept as its decoder's samples, its rows
/// made on demand (heeler_engine::banded::SourceRows) as the decode
/// makes them, to the bit: a JPEG, PNG, TIFF or WebP as the codes it
/// stores (3 bytes a pixel for an 8-bit JPEG, against the decode's 16),
/// a HEIF on macOS as the bitmap ImageIO draws, a raw file the develop
/// reads as its 16-bit develop (KeptDevelop). None for a file the
/// decode reads another way (a float or EXR frame, a HEIF with no OS
/// codec, a JPEG XL DNG, a develop turned away, a file whose own decode
/// fails and falls back to a preview): the caller decodes it whole, as
/// before.
pub fn decode_rows_with(path: &Path, opts: RawSourceOpts) -> Result<Option<std::sync::Arc<dyn heeler_engine::banded::SourceRows>>, IoError> {
    #[cfg(not(feature = "raw"))]
    let _ = opts;
    at_boundary(path, || {
        let bytes = read_image(path)?;
        if heic::is_heif(&bytes) {
            #[cfg(target_os = "macos")]
            return Ok(heic::keep_heif(&bytes).map(|k| std::sync::Arc::new(k) as std::sync::Arc<dyn heeler_engine::banded::SourceRows>));
            #[cfg(not(target_os = "macos"))]
            return Ok(None);
        }
        if is_raw_file(path, &bytes) {
            #[cfg(feature = "raw")]
            return keep_develop(path, &bytes, opts);
            #[cfg(not(feature = "raw"))]
            return Ok(None);
        }
        if exr_passes::is_exr(&bytes) {
            return Ok(None);
        }
        let mut kept = match keep_samples(&bytes, true, media_orientation(&bytes), false) {
            Ok(k) => k,
            Err(e) if memory::is_refusal(&e.to_string()) => return Err(e),
            Err(_) => return Ok(None),
        };
        if kept.sample_bytes == 4 {
            return Ok(None);
        }
        // unbake's gain, after the conversion as unbake runs after it.
        if let Some(stops) = bake::baked_exposure(&bytes).filter(|s| s.abs() >= 1e-4) {
            kept.gain = stops.exp2();
        }
        Ok(Some(std::sync::Arc::new(kept) as std::sync::Arc<dyn heeler_engine::banded::SourceRows>))
    })
}

/// A raw file's develop kept as its 16-bit samples, its rows made
/// on demand as decode_any_with makes them: the develop's samples scaled
/// (and under Blend, the Clip develop mixed toward the Blend develop by
/// the clipped areas' weight), capture sharpened run by run
/// (CaptureSharpenRows), rendered by the file's own instructions
/// (dng_gain, each pixel at its place in the frame) and unbaked. It
/// keeps 6 bytes a pixel, 13 under Blend, where the decode keeps 16.
#[cfg(feature = "raw")]
struct KeptDevelop {
    w: usize,
    h: usize,
    develop: KeptSamples16,
    sharpen: Option<heeler_engine::banded::CaptureSharpenRows>,
    rendering: Option<dng_gain::FileRendering>,
    gain: f32,
    /// The samples are a wide develop's (Rec. 2020 primaries), turned to
    /// Rec. 709 numbers as each row is made (wide_to_rec709).
    wide: bool,
}

/// A develop's samples: one develop and its scale, or the Clip and Blend
/// develops, the weight between them a byte a pixel, and Blend's scale.
#[cfg(feature = "raw")]
enum KeptSamples16 {
    One { rgb: Vec<u16>, gain: f32 },
    Blend { clip: Vec<u16>, blend: BlendRows, weight: Vec<u8>, gain: f32 },
    /// A linear DNG in lossless JPEG tiles (Apple ProRAW) kept as its
    /// file, its rows developed from the tiles under them by heeler-raw,
    /// the same to the bit as LibRaw's develop of the whole frame.
    Linear(Box<LinearKept>),
}

#[cfg(feature = "raw")]
const LINEAR_RUN: usize = 64;

/// What a linear DNG's kept develop needs: the file, the Clip develop's
/// numbers, and under Blend the Blend develop's and its scale, when
/// enough of the frame clipped (clipped_weight's rule).
#[cfg(feature = "raw")]
struct LinearKept {
    dng: heeler_raw::linear_dng::LinearDng,
    clip: heeler_raw::linear_dng::Numbers,
    blend: Option<(heeler_raw::linear_dng::Numbers, f32)>,
    gain: f32,
}

/// clipped_weight's rows `y0..y1`, from the Clip develop's rows `a..b`
/// (`window`, three samples a pixel), which must hold every row within
/// seven of the band that the frame has: the same arithmetic, row for
/// row, as clipped_weight over the whole frame.
#[cfg(feature = "raw")]
fn clipped_weight_rows(window: &[u16], a: usize, w: usize, h: usize, y0: usize, y1: usize) -> Vec<u8> {
    const AT_WHITE: u16 = (0.98 * 65535.0) as u16;
    const GROW: usize = 4;
    const FEATHER: usize = 3;
    let b = a + window.len() / (w * 3);
    let clipped = |r: usize, x: usize| { let p = &window[((r - a) * w + x) * 3..][..3]; p[0].max(p[1]).max(p[2]) >= AT_WHITE };
    // The horizontal grow, rows a..b.
    let mut hgrow = vec![false; (b - a) * w];
    for r in a..b {
        for x in 0..w {
            if clipped(r, x) {
                for xx in x.saturating_sub(GROW)..=(x + GROW).min(w - 1) {
                    hgrow[(r - a) * w + xx] = true;
                }
            }
        }
    }
    // The grown and horizontally boxed rows the band's vertical box reads.
    let g0 = y0.saturating_sub(FEATHER);
    let g1 = (y1 + FEATHER).min(h);
    let n = (2 * FEATHER + 1) as f32;
    let mut hbox = vec![0f32; (g1 - g0) * w];
    let mut grown = vec![0f32; w];
    for r in g0..g1 {
        for (x, g) in grown.iter_mut().enumerate() {
            let lo = r.saturating_sub(GROW).max(a);
            let hi = (r + GROW).min(h - 1).min(b - 1);
            *g = if (lo..=hi).any(|rr| hgrow[(rr - a) * w + x]) { 1.0 } else { 0.0 };
        }
        for x in 0..w {
            let mut sum = 0.0;
            for d in 0..=2 * FEATHER {
                sum += grown[(x + d).saturating_sub(FEATHER).min(w - 1)];
            }
            hbox[(r - g0) * w + x] = sum / n;
        }
    }
    let mut out = vec![0u8; (y1 - y0) * w];
    for y in y0..y1 {
        for x in 0..w {
            let mut sum = 0.0;
            for d in 0..=2 * FEATHER {
                let yy = (y + d).saturating_sub(FEATHER).min(h - 1);
                sum += hbox[(yy - g0) * w + x];
            }
            out[(y - y0) * w + x] = ((sum / n).clamp(0.0, 1.0) * 255.0).round() as u8;
        }
    }
    out
}

/// The Blend develop's rows that any weight reaches, packed: a row whose
/// weight is zero across it never reads the Blend develop, and clipping
/// is usually a sky or a lamp, so most rows are left out (a 48 MP ProRAW
/// kept 604 MiB under Blend, its whole second develop among them).
#[cfg(feature = "raw")]
struct BlendRows {
    /// Each frame row's place in `rows`, or u32::MAX for a row left out.
    at: Vec<u32>,
    rows: Vec<u16>,
    w: usize,
}

#[cfg(feature = "raw")]
impl BlendRows {
    fn keep(full: Vec<u16>, weight: &[u8], w: usize, h: usize) -> Result<Self, heeler_raw::RawError> {
        let wanted: Vec<bool> = (0..h).map(|y| weight[y * w..(y + 1) * w].iter().any(|&v| v != 0)).collect();
        let n = wanted.iter().filter(|k| **k).count();
        let mut rows = heeler_engine::memory::vector(n * w * 3, 0u16, "Blend develop rows")?;
        let mut at = vec![u32::MAX; h];
        let mut next = 0usize;
        for y in (0..h).filter(|&y| wanted[y]) {
            rows[next * w * 3..(next + 1) * w * 3].copy_from_slice(&full[y * w * 3..(y + 1) * w * 3]);
            at[y] = next as u32;
            next += 1;
        }
        Ok(BlendRows { at, rows, w })
    }

    /// Channel `c` of pixel `p` (frame order); only asked where the
    /// pixel's weight is not zero, so its row is kept.
    fn get(&self, p: usize, c: usize) -> u16 {
        let (y, x) = (p / self.w, p % self.w);
        self.rows[(self.at[y] as usize * self.w + x) * 3 + c]
    }

    fn bytes(&self) -> usize {
        self.rows.len() * 2 + self.at.len() * 4
    }
}

#[cfg(feature = "raw")]
impl KeptDevelop {
    /// The develop's rows `y0..y1`, unsharpened: sensor_to_imagebuf's and
    /// develop_full's arithmetic, pixel by pixel.
    fn develop_rows(&self, y0: usize, y1: usize) -> Result<ImageBuf, heeler_engine::EngineError> {
        let w = self.w;
        if let KeptSamples16::Linear(k) = &self.develop {
            return self.linear_rows(k, y0, y1);
        }
        let mut out = ImageBuf::try_new(w, y1 - y0)?;
        for (j, o) in out.data.chunks_exact_mut(4).enumerate() {
            let i = (y0 * w + j) * 3;
            match &self.develop {
                KeptSamples16::One { rgb, gain } => {
                    o[0] = rgb[i] as f32 / 65535.0 * gain;
                    o[1] = rgb[i + 1] as f32 / 65535.0 * gain;
                    o[2] = rgb[i + 2] as f32 / 65535.0 * gain;
                }
                KeptSamples16::Blend { clip, blend, weight, gain } => {
                    let wt = weight[y0 * w + j] as f32 / 255.0;
                    for c in 0..3 {
                        let kept = clip[i + c] as f32 / 65535.0;
                        o[c] = if wt == 0.0 { kept } else { kept + (blend.get(y0 * w + j, c) as f32 / 65535.0 * gain - kept) * wt };
                    }
                }
                KeptSamples16::Linear(_) => unreachable!("developed above"),
            }
            o[3] = 1.0;
        }
        if self.wide {
            wide_to_rec709(&mut out);
        }
        Ok(out)
    }

    /// A linear DNG's develop rows `y0..y1`, unsharpened: its Clip
    /// develop's rows, and under Blend the Blend develop's where the
    /// weight reaches, with develop_full's arithmetic.
    fn linear_rows(&self, k: &LinearKept, y0: usize, y1: usize) -> Result<ImageBuf, heeler_engine::EngineError> {
        let mut out = ImageBuf::try_new(self.w, y1 - y0)?;
        // Keep the Clip window and Blend samples bounded even when a
        // whole frame is requested for a refinement or a whole render.
        for a in (y0..y1).step_by(LINEAR_RUN) {
            let b = (a + LINEAR_RUN).min(y1);
            let rows = self.linear_run(k, a, b)?;
            out.data[(a - y0) * self.w * 4..(b - y0) * self.w * 4].copy_from_slice(&rows.data);
        }
        Ok(out)
    }

    fn linear_run(&self, k: &LinearKept, y0: usize, y1: usize) -> Result<ImageBuf, heeler_engine::EngineError> {
        let (w, h) = (self.w, self.h);
        let raw = |e: heeler_raw::RawError| match e {
            heeler_raw::RawError::Memory(m) => heeler_engine::EngineError::Memory(m),
            e => heeler_engine::EngineError::Memory(MemoryError::Allocation(e.to_string())),
        };
        let mut out = ImageBuf::try_new(w, y1 - y0)?;
        let Some((blend_numbers, gain)) = &k.blend else {
            let rgb = k.dng.rows(&k.clip, y0, y1).map_err(raw)?;
            for (o, p) in out.data.chunks_exact_mut(4).zip(rgb.chunks_exact(3)) {
                for c in 0..3 {
                    o[c] = p[c] as f32 / 65535.0 * k.gain;
                }
                o[3] = 1.0;
            }
            return Ok(out);
        };
        // The Clip rows the weight reads, seven past the band each way.
        let (a, b) = (y0.saturating_sub(7), (y1 + 7).min(h));
        let _job = heeler_engine::memory::Job::admit(heeler_engine::memory::sum([
            heeler_engine::memory::bytes(w, b - a, 3, 2)?,
            heeler_engine::memory::bytes(w, y1 - y0, 3, 2)?,
            heeler_engine::memory::bytes(w, b - a, 1, 6)?,
        ])?, "linear DNG develop rows")?;
        let window = k.dng.rows(&k.clip, a, b).map_err(raw)?;
        let weight = clipped_weight_rows(&window, a, w, h, y0, y1);
        let blended = if weight.iter().any(|&v| v != 0) { Some(k.dng.rows(blend_numbers, y0, y1).map_err(raw)?) } else { None };
        let clip = &window[(y0 - a) * w * 3..(y1 - a) * w * 3];
        for (j, o) in out.data.chunks_exact_mut(4).enumerate() {
            let wt = weight[j] as f32 / 255.0;
            for c in 0..3 {
                let kept = clip[j * 3 + c] as f32 / 65535.0;
                o[c] = match &blended {
                    Some(bl) if wt != 0.0 => kept + (bl[j * 3 + c] as f32 / 65535.0 * gain - kept) * wt,
                    _ => kept,
                };
            }
            o[3] = 1.0;
        }
        Ok(out)
    }

    /// The develop's rows sharpened, as the decode hands them to the
    /// file's rendering.
    fn sharpened_rows(&self, y0: usize, y1: usize) -> Result<ImageBuf, heeler_engine::EngineError> {
        let pre = |a: usize, b: usize| self.develop_rows(a, b);
        let _job = heeler_engine::memory::Job::admit(heeler_engine::memory::sum([
            heeler_engine::banded::SourceRows::bytes(self),
            heeler_engine::banded::SourceRows::workspace(self)?,
            heeler_engine::memory::bytes(self.w, y1 - y0, 4, 4)?,
        ])?, "RAW develop rows")?;
        match &self.sharpen {
            Some(s) => s.rows(y0, y1, &pre),
            None => pre(y0, y1),
        }
    }

    /// develop_looks_sane over the sharpened develop, its rows made a run
    /// at a time: the same pixels in the same order.
    fn looks_sane(&self) -> Result<bool, heeler_engine::EngineError> {
        let (w, h) = (self.w, self.h);
        if w < 8 || h < 8 {
            return Ok(true);
        }
        let (x0, y0) = (w / 4, h / 4);
        let (x1, y1) = (w * 3 / 4, h * 3 / 4);
        let mut diff = 0.0f64;
        let mut n = 0u64;
        let step = (((x1 - x0) * (y1 - y0)) / 20_000).max(1);
        let mut i = 0usize;
        let mut y = y0;
        while y < y1 {
            let end = (y + 64).min(y1);
            let rows = self.sharpened_rows(y, end)?;
            for yy in y..end {
                for x in x0..x1 - 1 {
                    i += 1;
                    if i % step != 0 {
                        continue;
                    }
                    diff += (rows.pixel(x, yy - y)[1] - rows.pixel(x + 1, yy - y)[1]).abs() as f64;
                    n += 1;
                }
            }
            y = end;
        }
        Ok(n == 0 || (diff / n as f64) < 0.15)
    }
}

#[cfg(feature = "raw")]
impl heeler_engine::banded::SourceRows for KeptDevelop {
    fn size(&self) -> (usize, usize) {
        (self.w, self.h)
    }
    fn bytes(&self) -> usize {
        match &self.develop {
            KeptSamples16::One { rgb, .. } => rgb.len() * 2,
            KeptSamples16::Blend { clip, blend, weight, .. } => clip.len() * 2 + blend.bytes() + weight.len(),
            KeptSamples16::Linear(k) => k.dng.bytes(),
        }
    }
    fn workspace(&self) -> Result<usize, heeler_engine::EngineError> {
        if let KeptSamples16::Linear(k) = &self.develop {
            return Ok(memory::sum([
                k.dng.workspace()?,
                memory::bytes(self.w, (LINEAR_RUN + 14).min(self.h), 1, 34)?,
            ])?);
        }
        self.sharpen.as_ref().map_or(Ok(0), |s| s.workspace())
    }
    fn rows(&self, y0: usize, y1: usize) -> Result<ImageBuf, heeler_engine::EngineError> {
        let mut img = self.sharpened_rows(y0, y1)?;
        if let Some(r) = &self.rendering {
            dng_gain::render_rows_in(&mut img, r, self.h, y0, self.wide);
        }
        if self.gain != 1.0 {
            for px in img.data.chunks_exact_mut(4) {
                px[0] *= self.gain;
                px[1] *= self.gain;
                px[2] *= self.gain;
            }
        }
        Ok(img)
    }
}

/// A linear DNG in lossless JPEG tiles kept as its file (heeler-raw's
/// linear_dng), on Apple's arm64 builds, whose LibRaw arithmetic
/// linear_dng reproduces to the bit; None for any other file or build,
/// which LibRaw develops as before. The frame-wide numbers are settled
/// here: the data maximum, and under Blend whether enough of the Clip
/// develop clipped (clipped_weight's 64 pixels).
#[cfg(feature = "raw")]
fn keep_linear(bytes: &[u8], dev: heeler_raw::DevelopOpts) -> Result<Option<(KeptSamples16, usize, usize, bool)>, heeler_raw::RawError> {
    // Its develop writes sRGB primaries alone: a wide one is the Rust
    // develop's, kept as its samples.
    if dev.wide || !cfg!(all(target_arch = "aarch64", target_vendor = "apple")) || !heeler_raw::linear_dng::enabled() {
        return Ok(None);
    }
    let Some(dng) = heeler_raw::linear_dng::LinearDng::open(bytes.to_vec(), dev)? else { return Ok(None) };
    // Kept as its file only where that is the smaller: a small frame's
    // developed samples weigh less than the file and its tables.
    let (w, h) = dng.size();
    if dng.bytes() >= memory::bytes(w, h, 3, 2)? {
        return Ok(None);
    }
    let _job = heeler_engine::memory::Job::admit(dng.bytes(), "linear DNG kept as its file")?;
    let data_max = dng.data_maximum()?;
    let clip = dng.numbers(data_max, 0);
    let blend = if dev.highlight == 2 && dng.count_at_white(&clip, (0.98 * 65535.0) as u16)? >= 64 {
        let n = dng.numbers(data_max, 2);
        Some((n, heeler_raw::linear_dng::LinearDng::headroom(&n).max(1.0)))
    } else {
        None
    };
    // A develop without a highlight mode, or a Clip develop standing for
    // Blend, scales by its own headroom, which is 1 without one.
    let kept = LinearKept { dng, clip, blend, gain: 1.0 };
    // A linear raw is not sensor data: it takes no capture sharpening.
    Ok(Some((KeptSamples16::Linear(Box::new(kept)), w, h, false)))
}

/// decode_any_with's RAW develop branch, kept (KeptDevelop): None wherever
/// that branch hands the file on to another reader.
#[cfg(feature = "raw")]
fn keep_develop(path: &Path, bytes: &[u8], opts: RawSourceOpts) -> Result<Option<std::sync::Arc<dyn heeler_engine::banded::SourceRows>>, IoError> {
    let _ = path;
    #[cfg(feature = "rawler")]
    if !opts.wide && rawler_selected() {
        return Ok(None);
    }
    if is_jxl_dng(bytes) {
        return Ok(None);
    }
    let dev = heeler_raw::DevelopOpts {
        half_size: false,
        fixed_white: false,
        camera_wb: opts.camera_wb,
        camera_matrix: opts.camera_matrix,
        highlight: opts.highlight,
        demosaic: opts.demosaic,
        wide: opts.wide,
    };
    let mut wide = false;
    let decoded = (|| -> Result<(KeptSamples16, usize, usize, bool), heeler_raw::RawError> {
        if let Some(linear) = keep_linear(bytes, dev)? {
            return Ok(linear);
        }
        if dev.highlight != 2 {
            let s = heeler_raw::decode_sensor_with(bytes, dev)?;
            wide = s.wide;
            return Ok((KeptSamples16::One { gain: s.headroom.max(1.0), rgb: s.rgb }, s.width, s.height, s.sensor_data));
        }
        let (clip, blend) = clip_and_blend(bytes, dev)?;
        let sensor_data = clip.sensor_data;
        let (w, h) = (clip.width, clip.height);
        wide = clip.wide;
        let Some((weight, blend)) = blend else {
            return Ok((KeptSamples16::One { gain: clip.headroom.max(1.0), rgb: clip.rgb }, w, h, sensor_data));
        };
        if (blend.width, blend.height) != (w, h) || blend.wide != clip.wide {
            return Ok((KeptSamples16::One { gain: clip.headroom.max(1.0), rgb: clip.rgb }, w, h, sensor_data));
        }
        let kept = BlendRows::keep(blend.rgb, &weight, w, h)?;
        Ok((KeptSamples16::Blend { gain: blend.headroom.max(1.0), clip: clip.rgb, blend: kept, weight }, w, h, sensor_data))
    })();
    let (develop, w, h, sensor_data) = match decoded {
        Ok(d) => d,
        Err(heeler_raw::RawError::Memory(e)) => return Err(e.into()),
        Err(_) => return Ok(None),
    };
    let mut kept = KeptDevelop { w, h, develop, sharpen: None, rendering: dng_gain::file_rendering(bytes), gain: 1.0, wide };
    if sensor_data && opts.capture_sharpen != 0 {
        let pre = |a: usize, b: usize| kept.develop_rows(a, b);
        let sharpen = heeler_engine::memory::with_retained(heeler_engine::banded::SourceRows::bytes(&kept), ||
            heeler_engine::banded::CaptureSharpenRows::new(opts.capture_sharpen as f32 / 100.0, heeler_engine::CAPTURE_SHARPEN_RADIUS, w, h, &pre))
            .map_err(|e| match e {
                heeler_engine::EngineError::Memory(m) => IoError::Memory(m),
                e => IoError::Unsupported(e.to_string()),
            })?;
        kept.sharpen = Some(sharpen);
    }
    // The develop is the photograph, as the decode judges it, or the
    // decode reads the file another way.
    let shape = ImageBuf { width: w, height: h, data: Vec::new() };
    let sane = bake::baked_exposure(bytes).is_some() || kept.looks_sane().map_err(|e| IoError::Unsupported(e.to_string()))?;
    if !sane || reduced_copy_of(&shape, bytes).is_some() {
        return Ok(None);
    }
    if let Some(stops) = bake::baked_exposure(bytes).filter(|s| s.abs() >= 1e-4) {
        kept.gain = stops.exp2();
    }
    Ok(Some(std::sync::Arc::new(kept) as std::sync::Arc<dyn heeler_engine::banded::SourceRows>))
}

/// A row source's error as the engine's: a refusal stays a refusal./// A row source's error as the engine's: a refusal stays a refusal.
fn rows_error(e: IoError) -> heeler_engine::EngineError {
    match e {
        IoError::Memory(m) => heeler_engine::EngineError::Memory(m),
        e => heeler_engine::EngineError::Memory(MemoryError::Allocation(e.to_string())),
    }
}

impl heeler_engine::banded::SourceRows for KeptSamples {
    fn size(&self) -> (usize, usize) {
        KeptSamples::size(self)
    }
    fn bytes(&self) -> usize {
        KeptSamples::bytes(self)
    }
    fn rows(&self, y0: usize, y1: usize) -> Result<ImageBuf, heeler_engine::EngineError> {
        self.make_rows(y0, y1).map_err(rows_error)
    }
}

impl heeler_engine::banded::SourceRows for heic::KeptRgba8 {
    fn size(&self) -> (usize, usize) {
        heic::KeptRgba8::size(self)
    }
    fn bytes(&self) -> usize {
        heic::KeptRgba8::bytes(self)
    }
    fn rows(&self, y0: usize, y1: usize) -> Result<ImageBuf, heeler_engine::EngineError> {
        self.make_rows(y0, y1).map_err(rows_error)
    }
}

/// The same decode, with a phone DNG left scene-linear: the sensor
/// develop without the file's baseline exposure, gain table map and
/// tone curve. For a merge of exposures, which needs light in the
/// units the sensor counted (2026-10-03: "stacks use scene-linear,
/// panoramas keep phone rendering"); a tone-mapped frame has had its
/// shadows lifted and its highlights pulled by amounts that differ
/// across the frame. Every other file decodes as ever.
pub fn decode_any_scene_linear(path: &Path, opts: RawSourceOpts) -> Result<ImageBuf, IoError> {
    at_boundary(path, || decode_any_inner(path, opts, Pixels::SceneLinear))
}

/// What a decode hands back for a file that carries its own rendering.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Pixels {
    /// Rendered by the file's instructions (src/dng_gain.rs): the
    /// picture, for viewing, editing and stitching.
    AsTheFileRenders,
    /// The develop alone, for a merge of exposures.
    SceneLinear,
}

impl Pixels {
    fn of(self, img: ImageBuf, bytes: &[u8], wide: bool) -> ImageBuf {
        match self {
            Pixels::AsTheFileRenders => as_the_file_renders(img, bytes, wide),
            Pixels::SceneLinear => img,
        }
    }
}

fn decode_any_inner(path: &Path, opts: RawSourceOpts, pixels: Pixels) -> Result<ImageBuf, IoError> {
    #[cfg(not(feature = "raw"))]
    let _ = opts;
    let bytes = read_image(path)?;
    let raw_file = is_raw_file(path, &bytes);
    // A develop turned away as noise, for the error if nothing else reads
    // the file (rejected_develop).
    #[allow(unused_mut)]
    let mut rejected: Option<(usize, usize)> = None;
    // A RAW the develop declines (a format or a variant of one it does
    // not read) or finds damaged, for the error in place of a stand-in.
    #[allow(unused_mut)]
    let mut declined: Option<IoError> = None;
    // A RAW whose container the develop does not know, for the error if
    // nothing after it reads the file (unread_raw).
    #[allow(unused_mut)]
    let mut unknown = false;
    if matches!(pixels, Pixels::SceneLinear) {
        if let Some(img) = decode_jpeg_reduced(&bytes, 0)? {
            return Ok(unbake(apply_orientation(img, media_orientation(&bytes)), &bytes));
        }
    }
    // HEIC through the OS codec, orientation already applied by the
    // decode; the image crate has no HEIF support, so without this the
    // file falls through to an honest UnsupportedFormat.
    if heic::is_heif(&bytes) {
        if let Some(img) = heic::decode_heif(&bytes) {
            return Ok(img);
        }
    }
    #[cfg(feature = "rawler")]
    if raw_file && !opts.wide && rawler_selected() {
        if let Some(img) = decode_rawler(path, &bytes) {
            if develop_looks_sane(&img) {
                return Ok(unbake(pixels.of(img, &bytes, false), &bytes));
            }
        }
    }
    // JPEG XL DNG goes to our own decoder: LibRaw has no reader for it
    // and would fall through to the embedded preview, which on these
    // files can be 256 pixels wide. A failure here is returned rather
    // than swallowed, because at develop and export quality a wrong
    // picture is worse than an honest error.
    if raw_file && is_jxl_dng(&bytes) {
        return decode_jxl_dng_with(&bytes, opts.wide).map(|img| pixels.of(img, &bytes, opts.wide));
    }
    #[cfg(feature = "raw")]
    if raw_file {
        let dev = heeler_raw::DevelopOpts {
            half_size: false,
            fixed_white: pixels == Pixels::SceneLinear,
            camera_wb: opts.camera_wb,
            camera_matrix: opts.camera_matrix,
            highlight: opts.highlight,
            demosaic: opts.demosaic,
            wide: opts.wide,
        };
        let decoded = develop_full(&bytes, dev);
        if let Err(heeler_raw::RawError::Memory(e)) = &decoded { return Err(e.clone().into()); }
        if let Err(e) = &decoded {
            declined = declined_raw(e);
            unknown = unknown_container(e);
        }
        // A GPR has no embedded preview or readable strip to fall back on:
        // what follows would only misname the damage (a "JPEG SOF" or
        // "photometric" error for a cut file). Say what went wrong.
        if let (Err(e), true) = (&decoded, heeler_raw::is_gpr(&bytes)) {
            return Err(gpr_error(e));
        }
        if let Ok((mut img, sensor_data)) = decoded {
            if sensor_data {
                capture_sharpen_develop(&mut img, opts, 1.0);
            }
            // A develop the size of the file's thumbnail IS the thumbnail:
            // a develop meeting a main image it has no decoder for can
            // develop the one IFD it reads (LibRaw did), and a 160 by 120 strip then wears
            // the photograph's name with raw color treatment on top (the
            // pink Capitol Reef sky of 2026-09-20, a RAW editor's HDR DNG).
            if develop_is_the_picture(&img, &bytes) && reduced_copy_of(&img, &bytes).is_none() {
                return Ok(unbake(pixels.of(img, &bytes, opts.wide), &bytes));
            }
            if !develop_is_the_picture(&img, &bytes) {
                rejected = Some((img.width, img.height));
            }
        }
    }
    #[cfg(not(feature = "raw"))]
    let _ = raw_file;
    // Phone JPEGs store pixels unrotated and describe the device's
    // attitude in EXIF; without this an inverted-landscape iPhone shot
    // developed upside down. The frame is turned as it converts.
    let orientation = media_orientation(&bytes);
    let out = match decode_bytes_oriented(&bytes, orientation) {
        Ok(img) => match (raw_file, reduced_copy_of(&img, &bytes)) {
            // The image crate reads a TIFF's first IFD, which in a DNG is
            // the thumbnail too. The largest embedded JPEG preview stands
            // in when there is one; otherwise the file is refused in
            // words, since a thumbnail shown as the photograph is a
            // wrong picture and a wrong picture is worse than an error.
            (true, Some(_)) if declined.is_some() => Err(declined.take().unwrap()),
            (true, Some(full)) => {
                if pixels == Pixels::SceneLinear {
                    return Err(IoError::Unsupported(format!(
                        "scene-linear stack member needs its {} x {} sensor develop, not a rendered preview", full.0, full.1
                    )));
                }
                let preview = extract_raw_preview(&bytes)
                    .and_then(|p| decode_bytes_oriented(p, raw_orientation(&bytes)).ok())
                    .filter(|p| reduced_copy_of(p, &bytes).is_none());
                match preview {
                    Some(p) => Ok(p),
                    None => Err(thumbnail_only(full, &img, orientation)),
                }
            }
            _ => Ok(img),
        },
        Err(original) if memory::is_refusal(&original.to_string()) => Err(original),
        Err(original) if pixels == Pixels::SceneLinear && raw_file => Err(declined.take().unwrap_or(original)),
        Err(_) if declined.is_some() => Err(declined.take().unwrap()),
        Err(original) => match extract_raw_preview(&bytes) {
            Some(preview) => {
                decode_bytes_oriented(preview, raw_orientation(&bytes))
            }
            None => Err(original),
        },
    };
    match (out, rejected) {
        (Err(e), Some(size)) if !memory::is_refusal(&e.to_string()) => Err(rejected_develop(size)),
        (Err(e), None) if unknown && !matches!(e, IoError::Memory(_) | IoError::Unsupported(_)) && !memory::is_refusal(&e.to_string()) => Err(unread_raw()),
        (out, _) => out.map(|img| unbake(img, &bytes)),
    }
}

/// The photograph's real size when `img` is a reduced copy of it: a
/// decode with less than a quarter of the pixels the file's largest
/// frame declares is a thumbnail or preview IFD, not the picture. None
/// for a decode the size of the picture, or for a file that declares
/// nothing.
pub fn reduced_copy_of(img: &ImageBuf, bytes: &[u8]) -> Option<(u32, u32)> {
    let (w, h) = largest_frame(bytes)?;
    let full = w as u64 * h as u64;
    let got = img.width as u64 * img.height as u64;
    (got.saturating_mul(4) < full).then_some((w, h))
}

/// Puts back the headroom a baked DNG was scaled down to fit.
///
/// A merge holds highlights above scene white, and 16 unsigned bits do
/// not, so the bake divides the frame down and records what it divided by
/// as an exposure offset. This multiplies it back, which is the whole
/// difference between reopening a baked merge and getting the picture you
/// baked, or a darker one.
///
/// Only ever touches files this app wrote: `baked_exposure` returns None
/// for anything else, camera DNGs very much included.
fn unbake(mut img: ImageBuf, bytes: &[u8]) -> ImageBuf {
    let Some(stops) = bake::baked_exposure(bytes) else {
        return img;
    };
    if stops.abs() < 1e-4 {
        return img;
    }
    let gain = stops.exp2();
    for px in img.data.chunks_exact_mut(4) {
        px[0] *= gain;
        px[1] *= gain;
        px[2] *= gain;
    }
    img
}

/// Renders a sensor develop by the instructions its DNG carries: a
/// phone's baseline exposure, gain table map and tone curve
/// (src/dng_gain.rs). Only ever a develop of the file's own pixels:
/// the embedded preview a failed develop falls back to is the phone's
/// finished picture and has had all three already. Anything without a
/// gain table map passes through untouched.
fn as_the_file_renders(mut img: ImageBuf, bytes: &[u8], wide: bool) -> ImageBuf {
    if let Some(rendering) = dng_gain::file_rendering(bytes) {
        if wide {
            dng_gain::render_wide(&mut img, &rendering);
        } else {
            dng_gain::render(&mut img, &rendering);
        }
    }
    img
}

/// Applies an EXIF orientation (1..8) to decoded pixels. Embedded RAW
/// previews are stored unrotated with an orientation tag; without this,
/// portrait thumbnails display sideways.
pub fn apply_orientation(img: ImageBuf, orientation: u16) -> ImageBuf {
    if orientation <= 1 || orientation > 8 {
        return img;
    }
    let (w, h) = (img.width, img.height);
    let swaps = matches!(orientation, 5 | 6 | 7 | 8);
    let (ow, oh) = if swaps { (h, w) } else { (w, h) };
    let mut out = ImageBuf::new(ow, oh);
    for y in 0..h {
        for x in 0..w {
            let (nx, ny) = oriented(orientation, x, y, w, h);
            out.set_pixel(nx, ny, img.pixel(x, y));
        }
    }
    out
}

/// Where an EXIF orientation (2..8) moves the pixel at (x, y) of a w by h
/// frame: one table for apply_orientation and the turning decode.
fn oriented(orientation: u16, x: usize, y: usize, w: usize, h: usize) -> (usize, usize) {
    match orientation {
        2 => (w - 1 - x, y),             // mirror horizontal
        3 => (w - 1 - x, h - 1 - y),     // rotate 180
        4 => (x, h - 1 - y),             // mirror vertical
        5 => (y, x),                     // transpose
        6 => (h - 1 - y, x),             // rotate 90 CW
        7 => (h - 1 - y, w - 1 - x),     // transverse
        _ => (y, w - 1 - x),             // 8: rotate 90 CCW
    }
}

/// Sanity check on a develop result: real photographs have strongly
/// correlated neighboring pixels; a decoder fed a compression format it
/// does not understand can "succeed" with pure noise (LibRaw 0.21 did
/// exactly that for Panasonic v7 files). Samples the center region; even
/// very high-ISO frames stay far under this threshold.
/// Whether a sensor develop is a picture rather than noise.
///
/// The gate every RAW decode above has to pass before it is displayed:
/// unsupported compression decodes into a mosaic that is technically an
/// image, and showing it is worse than showing the camera's preview. A
/// failure here is silent by design (the caller falls back), which is
/// exactly why the DNG verification probe reports it out loud.
pub fn develop_looks_sane(img: &ImageBuf) -> bool {
    if img.width < 8 || img.height < 8 {
        return true;
    }
    let (x0, y0) = (img.width / 4, img.height / 4);
    let (x1, y1) = (img.width * 3 / 4, img.height * 3 / 4);
    let mut diff = 0.0f64;
    let mut n = 0u64;
    let step = (((x1 - x0) * (y1 - y0)) / 20_000).max(1);
    let mut i = 0usize;
    for y in y0..y1 {
        for x in x0..x1 - 1 {
            i += 1;
            if i % step != 0 {
                continue;
            }
            diff += (img.pixel(x, y)[1] - img.pixel(x + 1, y)[1]).abs() as f64;
            n += 1;
        }
    }
    n == 0 || (diff / n as f64) < 0.15
}

/// Whether a RAW develop is the photograph: it passes
/// develop_looks_sane, or the file is Heeler's own bake. The noise test
/// is for a camera's compression the develop misreads, which develops
/// into noise; a bake is a format Heeler writes and reads, and a
/// picture that is itself mostly fine noise is still the picture. A max
/// stack of 432 night frames (2026-10-08) keeps every frame's
/// brightest noise, failed the test, and then had nothing to fall back
/// on: a bake carries no preview, and the image crate cannot read a
/// linear DNG, so the canvas sat on "unknown photometric
/// interpretation" and retried.
#[cfg(feature = "raw")]
fn develop_is_the_picture(img: &ImageBuf, bytes: &[u8]) -> bool {
    bake::baked_exposure(bytes).is_some() || develop_looks_sane(img)
}

/// The error for a RAW file the develop does not open, said as that: the
/// camera's embedded JPEG is no stand-in for its develop. None for a
/// failure that is not about the file (a cancel), which keeps the
/// fallbacks it always had.
#[cfg(feature = "raw")]
fn declined_raw(e: &heeler_raw::RawError) -> Option<IoError> {
    match e {
        // No container the develop knows: the readers after it, and the
        // file's own preview, answer as they always have.
        heeler_raw::RawError::Unsupported(why) if why == "not a TIFF" || why == "not a DNG" => None,
        // A format the develop reads, from a camera newer than its tables:
        // about the camera, not the format. Most formats look up the
        // camera's frame geometry before its color calibration, so a new
        // camera is turned away for the first as often as the second.
        heeler_raw::RawError::Unsupported(why) if why == "a camera without calibrations" || why == "a camera and frame size without geometry" => Some(IoError::Unsupported("this camera is not supported yet (Heeler does not know it yet), so its RAW files cannot be developed".into())),
        heeler_raw::RawError::Unsupported(why) => Some(IoError::Unsupported(format!("this RAW file's format is not supported yet ({why}), so it cannot be developed"))),
        heeler_raw::RawError::Damaged(why) => Some(IoError::Unsupported(format!("this RAW file is damaged ({why}), so it cannot be developed"))),
        _ => None,
    }
}

/// The error for a GoPro GPR the develop could not read, said as
/// declined_raw says a RAW file's: the app takes either for a file that
/// cannot be developed. A cancel stays what it was.
#[cfg(feature = "raw")]
fn gpr_error(e: &heeler_raw::RawError) -> IoError {
    match e {
        heeler_raw::RawError::Gpr(_) | heeler_raw::RawError::Unsupported(_) | heeler_raw::RawError::Damaged(_) => IoError::Unsupported(format!("{e}, so it cannot be developed")),
        _ => IoError::Unsupported(e.to_string()),
    }
}

/// Whether the develop turned `e`'s file away for its container: none it
/// knows (declined_raw leaves these to the readers after it).
#[cfg(feature = "raw")]
fn unknown_container(e: &heeler_raw::RawError) -> bool {
    matches!(e, heeler_raw::RawError::Unsupported(why) if why == "not a TIFF" || why == "not a DNG")
}

/// The error for a RAW file nothing here reads: the develop knows no
/// container in it, and neither the image readers nor an embedded
/// preview make a picture of it.
fn unread_raw() -> IoError {
    IoError::Unsupported("this RAW file's format is not supported yet, so it cannot be developed".into())
}

/// The refusal of `thumb` (as turned by `orientation`) as the picture
/// of a file whose photograph is `full`: a thumbnail shown as the
/// photograph is a wrong picture, and a wrong picture is worse than an
/// error.
fn thumbnail_only(full: (u32, u32), thumb: &ImageBuf, orientation: u16) -> IoError {
    // The thumbnail's size as stored, before the turn.
    let (tw, th) = if matches!(orientation, 5..=8) { (thumb.height, thumb.width) } else { (thumb.width, thumb.height) };
    IoError::Unsupported(format!(
        "the photograph in this file is {} x {} but only its {} x {} thumbnail could be read; its main image uses an encoding this build cannot decode",
        full.0, full.1, tw, th
    ))
}

/// The answer when a develop was turned away as noise and nothing after
/// it could read the file either: that, rather than the last reader's
/// complaint (the image crate's TIFF reader on a linear DNG, which says
/// nothing about why the develop was not used).
fn rejected_develop(size: (usize, usize)) -> IoError {
    IoError::Unsupported(format!(
        "the RAW develop ({} x {}) read as noise rather than a photograph, and the file has no other picture this build can read",
        size.0, size.1
    ))
}

/// User-facing develop options for the RAW source node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RawSourceOpts {
    pub camera_wb: bool,
    pub camera_matrix: bool,
    /// Highlight handling: 0 clip, 2 blend (an old edit's 3..9 rebuild
    /// develops as clip).
    pub highlight: i32,
    /// The demosaic: -1, the develop's own (an old edit's other choices
    /// develop as it).
    pub demosaic: i32,
    /// Capture sharpening, 0..100 (the Source section's Sharpening):
    /// what every RAW develop owes the picture for the demosaic, the
    /// sensor's anti-aliasing filter and the lens, applied at the
    /// develop to sensor data only. 0 is the unsharpened develop.
    pub capture_sharpen: u8,
    /// Develop a RAW for a photograph edited in the Rec. 2020 working
    /// space: the colors past sRGB the camera saw come out as Rec. 709
    /// samples below zero rather than cut at zero. Other files decode as
    /// they do without it.
    pub wide: bool,
}

/// The Source section's Sharpening for a photograph nobody has touched
/// (2026-09-29, two reference RAW editors and Heeler side by side at 100 percent:
/// "Heeler is below any acceptable quality"). One reference editor sharpens every
/// RAW by default and the other harder. At 60 the S5 II canyon's sunlit face goes
/// from a fine-detail acutance of 0.208 (the unsharpened develop, an open-source
/// editor's unsharpened RCD reads 0.198) to 0.264, beside macOS's own RAW develop
/// at 0.254: measured by the desktop's quality probe (quality_probe.rs),
/// 2026-09-29.
pub const DEFAULT_CAPTURE_SHARPEN: u8 = 60;

impl Default for RawSourceOpts {
    fn default() -> Self {
        // Highlights blend: a blown sky stays neutral and keeps what one
        // channel saw (highlight_neutrality.rs in heeler-raw).
        RawSourceOpts { camera_wb: true, camera_matrix: true, highlight: 2, demosaic: -1, capture_sharpen: DEFAULT_CAPTURE_SHARPEN, wide: false }
    }
}

/// Capture sharpening at the develop. `scale` is this develop's pixels
/// per sensor pixel (1 at full size, 0.5 for the half-size preview
/// develop), so the radius means the same stretch of the photograph in
/// both and the preview shows what the export will.
#[cfg(feature = "raw")]
fn capture_sharpen_develop(img: &mut ImageBuf, opts: RawSourceOpts, scale: f32) {
    if opts.capture_sharpen == 0 {
        return;
    }
    heeler_engine::capture_sharpen(img, opts.capture_sharpen as f32 / 100.0, heeler_engine::CAPTURE_SHARPEN_RADIUS * scale);
}

/// Preview-speed decode: RAW files demosaic at half size (~4x faster than
/// the export-quality path; previews are downscaled below that anyway),
/// falling back to the embedded JPEG preview, then standard decoders. A
/// develop that decodes into noise (unsupported compression) falls back
/// instead of being displayed.
pub fn decode_preview(path: &Path) -> Result<ImageBuf, IoError> {
    decode_preview_with(path, RawSourceOpts::default())
}

pub fn decode_preview_with(path: &Path, opts: RawSourceOpts) -> Result<ImageBuf, IoError> {
    at_boundary(path, || decode_preview_inner(path, opts, None, Pixels::AsTheFileRenders))
}

/// A preview tier asks the native decoder for reduced pixels before allocation.
/// Other platforms retain the portable decode path and its admission guard.
pub fn decode_preview_at(path: &Path, opts: RawSourceOpts, edge: usize) -> Result<ImageBuf, IoError> {
    preview_at(path, opts, edge, Pixels::AsTheFileRenders)
}

/// The preview tier of `decode_any_scene_linear`: a phone DNG's develop
/// without the file's rendering, for a stack's preview merge.
pub fn decode_preview_scene_linear_at(path: &Path, opts: RawSourceOpts, edge: usize) -> Result<ImageBuf, IoError> {
    preview_at(path, opts, edge, Pixels::SceneLinear)
}

fn preview_at(path: &Path, opts: RawSourceOpts, edge: usize, pixels: Pixels) -> Result<ImageBuf, IoError> {
    at_boundary(path, || {
        // Preserve the established RAW develop while it fits. The native
        // reduced image is the lower-memory escape path, not an export source.
        match memory::catch(|| decode_preview_inner(path, opts, Some(edge), pixels)).map_err(IoError::from).and_then(|v| v) {
            Ok(img) => Ok(img),
            Err(e) if memory::is_refusal(&e.to_string()) => {
                let bytes = read_image(path)?;
                // The reduced stand-ins below are the phone's finished
                // preview, which is no scene-linear frame: a merge that
                // asked for one is refused rather than handed it.
                if pixels == Pixels::SceneLinear && (bytes.starts_with(&[255, 216]) || is_raw_file(path, &bytes)) {
                    return Err(e);
                }
                // Never the system decoder for an OpenEXR: it reads the
                // file wrongly, and the reduced decode above already
                // asked for the least this preview can be.
                if exr_passes::is_exr(&bytes) {
                    return Err(e);
                }
                if let Some(preview) = extract_raw_preview(&bytes) {
                    if let Some(img) = heic::decode_thumbnail(preview, edge) {
                        memory::note_preview_reduction(format!("Preview uses a reduced embedded image because {e}: {}", path.display()));
                        return Ok(apply_orientation(img, raw_orientation(&bytes)));
                    }
                }
                match heic::decode_thumbnail(&bytes, edge) {
                    Some(img) => {
                        memory::note_preview_reduction(format!("Preview uses a reduced native decode because {e}: {}", path.display()));
                        Ok(img)
                    }
                    None => Err(e),
                }
            }
            Err(e) => Err(e),
        }
    })
}

fn decode_preview_inner(path: &Path, opts: RawSourceOpts, edge: Option<usize>, pixels: Pixels) -> Result<ImageBuf, IoError> {
    #[cfg(not(feature = "raw"))]
    let _ = opts;
    let bytes = read_image(path)?;
    let raw_file = is_raw_file(path, &bytes);
    // A RAW whose container the develop does not know, as in
    // decode_any_inner.
    #[allow(unused_mut)]
    let mut unknown = false;
    // A scene-linear render is previewed at the tier's size, reduced
    // while its blocks are read; the full planes belong to export.
    if exr_passes::is_exr(&bytes) {
        return exr_passes::decode_beauty_reduced(&bytes, edge.unwrap_or(PREVIEW_EDGE).max(1));
    }
    if heic::is_heif(&bytes) {
        if let Some(image) = heic::decode_heif(&bytes) { return Ok(image); }
    }
    if raw_file && is_jxl_dng(&bytes) {
        // No half-size shortcut on this path: JPEG XL tiles decode
        // whole. Falling back is allowed here, unlike at develop
        // quality, because a preview's job is to show something.
        match decode_jxl_dng_with(&bytes, opts.wide) {
            Ok(img) => return Ok(pixels.of(img, &bytes, opts.wide)),
            Err(e) if memory::is_refusal(&e.to_string()) => return Err(e),
            Err(e) if pixels == Pixels::SceneLinear => return Err(e),
            Err(_) => {}
        }
    }
    #[cfg(feature = "raw")]
    if raw_file {
        let dev = heeler_raw::DevelopOpts {
            half_size: true,
            fixed_white: pixels == Pixels::SceneLinear,
            camera_wb: opts.camera_wb,
            camera_matrix: opts.camera_matrix,
            highlight: opts.highlight,
            demosaic: opts.demosaic,
            wide: opts.wide,
        };
        let decoded = heeler_raw::decode_sensor_with(&bytes, dev);
        if let Err(heeler_raw::RawError::Memory(e)) = &decoded { return Err(e.clone().into()); }
        // A RAW the develop does not open says so, rather than showing the
        // camera's JPEG as though it were the develop (the library's
        // thumbnail still shows it). Only a reader that decodes the whole
        // picture may still answer for it.
        if let Some(e) = decoded.as_ref().err().and_then(declined_raw) {
            return match decode_bytes_oriented(&bytes, media_orientation(&bytes)) {
                Ok(img) if reduced_copy_of(&img, &bytes).is_none() => Ok(unbake(img, &bytes)),
                _ => Err(e),
            };
        }
        unknown = decoded.as_ref().err().is_some_and(unknown_container);
        // A GPR has no embedded preview or readable strip to fall back on:
        // what follows would only misname the damage (a "JPEG SOF" or
        // "photometric" error for a cut file). Say what went wrong.
        if let (Err(e), true) = (&decoded, heeler_raw::is_gpr(&bytes)) {
            return Err(gpr_error(e));
        }
        if let Ok(sensor) = decoded {
            let sensor_data = sensor.sensor_data;
            let sensor_wide = sensor.wide;
            let mut img = sensor_to_imagebuf(sensor);
            // The half-size develop is one pixel per two sensor pixels,
            // so the same sharpening reaches half as far in its pixels.
            if sensor_data {
                capture_sharpen_develop(&mut img, opts, 0.5);
            }
            if develop_is_the_picture(&img, &bytes) && (sensor_data || reduced_copy_of(&img, &bytes).is_none()) {
                return Ok(unbake(pixels.of(img, &bytes, sensor_wide), &bytes));
            }
        }
    }
    // The camera's own preview, when it is the picture and not a
    // thumbnail of it (decode_any_inner asks the same of it).
    if raw_file && pixels == Pixels::AsTheFileRenders {
        if let Some(preview) = extract_raw_preview(&bytes) {
            if let Ok(img) = decode_bytes_oriented(preview, raw_orientation(&bytes)) {
                if reduced_copy_of(&img, &bytes).is_none() {
                    return Ok(img);
                }
            }
        }
    }
    // Average scene-linear samples after color ingestion. DCT scaling
    // averages encoded samples and darkens fine bright detail.
    if let (Pixels::SceneLinear, Some(edge)) = (pixels, edge) {
        if let Some(img) = decode_jpeg_with(&bytes, 0, Some(edge))? {
            return Ok(unbake(apply_orientation(img, media_orientation(&bytes)), &bytes));
        }
    }
    let orientation = media_orientation(&bytes);
    let out = decode_bytes_oriented(&bytes, orientation).and_then(|img| {
        match (raw_file, reduced_copy_of(&img, &bytes)) {
            (true, Some(_)) if pixels == Pixels::SceneLinear => {
                Err(IoError::Unsupported("scene-linear stack member needs a sensor develop, not a thumbnail".into()))
            }
            // What the full develop refuses, the preview refuses too, so a
            // tier never shows a thumbnail the develop then turns away.
            (true, Some(full)) => Err(thumbnail_only(full, &img, orientation)),
            _ => Ok(unbake(img, &bytes)),
        }
    });
    #[cfg(feature = "raw")]
    if let Err(e) = &out {
        if unknown && !matches!(e, IoError::Memory(_) | IoError::Unsupported(_)) && !memory::is_refusal(&e.to_string()) {
            return Err(unread_raw());
        }
    }
    #[cfg(not(feature = "raw"))]
    let _ = unknown;
    out
}

/// A JPEG through turbo, with optional DCT reduction. A zero edge keeps
/// every input pixel. Scene-linear stacks use the full decode before
/// color conversion and area reduction.
fn decode_jpeg_reduced(bytes: &[u8], edge: usize) -> Result<Option<ImageBuf>, IoError> {
    decode_jpeg_with(bytes, edge, None)
}

fn decode_jpeg_with(bytes: &[u8], native_edge: usize, linear_edge: Option<usize>) -> Result<Option<ImageBuf>, IoError> {
    if !bytes.starts_with(&[255, 216]) {
        return Ok(None);
    }
    let Some((w, h, rgb)) = fast_jpeg::decode_reduced(bytes, native_edge)? else { return Ok(None) };
    let _job = Job::admit(memory::sum([rgb.len(), memory::bytes(w, h, 1, 32)?, bytes.len()])?, "JPEG color conversion")?;
    let profile = input_color::jpeg_profile(&mut Cursor::new(bytes));
    if let Some(edge) = linear_edge.filter(|edge| *edge > 0 && w.max(h) > *edge) {
        if matches!(profile, Ok(None)) && input_color::WORKING_SPACE.name == "linear-srgb"
            && media_orientation(bytes) == 1 && bake::baked_exposure(bytes).is_none() {
            // Read linear values as the area reducer needs them, avoiding
            // a full float image without changing its sums or admission.
            return Ok(Some(heeler_engine::downscale::downscale_rgb8_linear(&rgb, w, h, edge, jpeg_linear_values())));
        }
    }
    let mut out = ImageBuf::try_new(w, h)?;
    ingest_jpeg_rgb8(&mut out, &rgb, profile.as_ref().map(|p| p.as_deref()).map_err(|e| *e));
    Ok(Some(out))
}

fn jpeg_linear_values() -> &'static [f32; 256] {
    static LINEAR: std::sync::OnceLock<[f32; 256]> = std::sync::OnceLock::new();
    LINEAR.get_or_init(|| std::array::from_fn(|v| srgb_to_linear(v as f32 / 255.0)))
}

fn ingest_jpeg_rgb8(out: &mut ImageBuf, rgb: &[u8], profile: Result<Option<&[u8]>, &str>) {
    if matches!(profile, Ok(None)) && input_color::WORKING_SPACE.name == "linear-srgb" {
        // JPEG samples have only 256 values. Keep their exact transfer
        // result instead of repeating a power function for every pixel.
        let linear = jpeg_linear_values();
        for (dest, px) in out.data.chunks_exact_mut(4).zip(rgb.chunks_exact(3)) {
            for c in 0..3 { dest[c] = linear[px[c] as usize]; }
            dest[3] = 1.0;
        }
        return;
    }
    for (dest, px) in out.data.chunks_exact_mut(4).zip(rgb.chunks_exact(3)) {
        for c in 0..3 {
            dest[c] = px[c] as f32 / 255.0;
        }
        dest[3] = 1.0;
    }
    input_color::ingest(out, profile);
}

/// Fast decode for thumbnails: prefers the RAW file's embedded JPEG
/// preview over a full sensor demosaic (orders of magnitude cheaper, and
/// visually identical at thumbnail sizes), then standard decoders, and
/// only demosaics as a last resort. Library browsing must never pay the
/// develop-quality price per file. Embedded previews are rotated to their
/// EXIF orientation, so portrait shots thumbnail as portraits.
pub fn decode_thumbnail(path: &Path) -> Result<ImageBuf, IoError> {
    at_boundary(path, || decode_thumbnail_inner(path))
}

/// The longer side a preview decode of a scene-linear file is held to
/// when no edge is asked for: the preview tier the desktop renders at.
pub const PREVIEW_EDGE: usize = 2048;
/// The longer side a thumbnail decode is held to, the size the system
/// decoder's thumbnails already use.
pub const THUMBNAIL_EDGE: usize = 1200;

fn decode_thumbnail_inner(path: &Path) -> Result<ImageBuf, IoError> {
    let bytes = read_image(path)?;
    let raw_file = is_raw_file(path, &bytes);
    // An OpenEXR has no embedded preview and the system decoder reads
    // it wrongly (premultiplied, re-linearized), so its thumbnail is
    // its own beauty, reduced while the blocks are read.
    if exr_passes::is_exr(&bytes) {
        return exr_passes::decode_beauty_reduced(&bytes, THUMBNAIL_EDGE);
    }
    if heic::is_heif(&bytes) {
        if let Some(image) = heic::decode_thumbnail(&bytes, 1200) { return Ok(image); }
    }
    if raw_file {
        // A GPR has no preview (so no scan for one), and the TIFF reader below cannot read its
        // VC-5 tile: develop it at half size (plenty for a thumbnail), and
        // report a damaged one as itself.
        #[cfg(feature = "raw")]
        if heeler_raw::is_gpr(&bytes) {
            return match heeler_raw::decode_sensor_half(&bytes) {
                Ok(sensor) => Ok(unbake(as_the_file_renders(sensor_to_imagebuf(sensor), &bytes, false), &bytes)),
                Err(heeler_raw::RawError::Memory(e)) => Err(e.into()),
                Err(e) => Err(gpr_error(&e)),
            };
        }
        // A raw saved as a .tif carries only a postage stamp of itself
        // (156 by 104 on a Kodak DCS 520C): develop it at half size too.
        #[cfg(feature = "raw")]
        if is_tiff_extension(path) {
            match heeler_raw::decode_sensor_half(&bytes) {
                Ok(sensor) => return Ok(unbake(as_the_file_renders(sensor_to_imagebuf(sensor), &bytes, false), &bytes)),
                Err(heeler_raw::RawError::Memory(e)) => return Err(e.into()),
                Err(_) => {}
            }
        }
        if let Some(preview) = extract_raw_preview(&bytes) {
            if let Ok(img) = decode_bytes_oriented(preview, raw_orientation(&bytes)) {
                return Ok(img);
            }
        }
        if is_jxl_dng(&bytes) {
            return decode_jxl_dng(&bytes).map(|img| unbake(as_the_file_renders(img, &bytes, false), &bytes));
        }
    }
    match decode_bytes_oriented(&bytes, media_orientation(&bytes)) {
        Ok(img) => Ok(unbake(img, &bytes)),
        Err(original) => {
            #[cfg(feature = "raw")]
            if raw_file {
                if let Ok(sensor) = heeler_raw::decode_sensor(&bytes) {
                    return Ok(unbake(as_the_file_renders(sensor_to_imagebuf(sensor), &bytes, false), &bytes));
                }
            }
            Err(original)
        }
    }
}

#[derive(Default)]
struct Encoded(Vec<u8>);
impl std::io::Write for Encoded {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.try_reserve(bytes.len()).map_err(|_| std::io::Error::other("Not enough memory for encoded image"))?;
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
}

/// An encoder's admission: what it allocates beside the frame it is
/// handed, `per_pixel` bytes a pixel, plus 64 KiB of headers and tables.
/// The figures are the encoder's worst measured on a frame of noise,
/// where nothing compresses (measure_encode_peaks in heeler-engine's
/// tests/export_peak.rs), with a quarter on top: its samples, and the
/// output growing by doubling until it holds a file larger than they
/// are. Each asked 48 before, which at 48 MP was 2232 MiB for a JPEG
/// that holds about 470.
fn encode_admission(buf: &ImageBuf, per_pixel: usize) -> Result<usize, MemoryError> {
    memory::sum([memory::bytes(buf.width, buf.height, 1, per_pixel)?, 64 * 1024])
}

fn encode_capacity(buf: &ImageBuf, bytes_per_pixel: usize) -> Result<Vec<u8>, IoError> {
    let count = memory::bytes(buf.width, buf.height, 1, bytes_per_pixel)?;
    if buf.width > u32::MAX as usize || buf.height > u32::MAX as usize {
        return Err(MemoryError::Geometry("encoder dimensions".into()).into());
    }
    let mut v = memory::vector(count, 0u8, "encoder pixels")?;
    v.clear();
    Ok(v)
}

#[cfg(test)]
fn to_srgb_u8(buf: &ImageBuf, include_alpha: bool) -> Result<Vec<u8>, IoError> {
    to_u8_in(buf, include_alpha, OutputSpace::Srgb)
}

/// The 8-bit samples of `buf` in `space`, under the sRGB transfer.
fn to_u8_in(buf: &ImageBuf, include_alpha: bool, space: OutputSpace) -> Result<Vec<u8>, IoError> {
    use rayon::prelude::*;
    let m = space.from_working();
    let channels = if include_alpha { 4 } else { 3 };
    let mut out = encode_capacity(buf, channels)?;
    let count = memory::bytes(buf.width, buf.height, 1, channels)?;
    out.resize(count, 0);
    if count == 0 {
        return Ok(out);
    }
    out.par_chunks_mut(buf.width * channels).zip(buf.data.par_chunks(buf.width * 4)).for_each(|(row, src)| {
        for (px, s) in row.chunks_exact_mut(channels).zip(src.chunks_exact(4)) {
            let v = OutputSpace::rgb(m, s);
            for c in 0..3 {
                px[c] = srgb_u8(v[c]);
            }
            if include_alpha {
                px[3] = (s[3].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            }
        }
    });
    Ok(out)
}

/// Encodes to 8-bit sRGB PNG, preserving alpha. The sRGB profile rides
/// along (iCCP): untagged color is formally undefined, and "everyone
/// assumes sRGB" stops being true exactly where it matters, in print
/// pipelines and on wide-gamut displays.
pub fn encode_png(buf: &ImageBuf) -> Result<Vec<u8>, IoError> {
    encode_png_in(buf, OutputSpace::Srgb)
}

/// encode_png with the colors written in `space` and its profile
/// embedded.
pub fn encode_png_in(buf: &ImageBuf, space: OutputSpace) -> Result<Vec<u8>, IoError> {
    // 17.4 bytes a pixel measured on noise.
    let _job = Job::admit(encode_admission(buf, 22)?, "image encoding, metadata and output")?;
    let data = to_u8_in(buf, true, space)?;
    png_from_samples(&data, buf.width, buf.height, ExtendedColorType::Rgba8, space)
}

/// The PNG of `data` (8-bit RGBA, or 16-bit RGBA in native byte order),
/// `width` by `height`, tagged with `space`'s profile: what encode_png,
/// encode_png16 and a band sink's PNG (band_sink.rs) write.
pub(crate) fn png_from_samples(data: &[u8], width: usize, height: usize, color: ExtendedColorType, space: OutputSpace) -> Result<Vec<u8>, IoError> {
    let mut bytes = Encoded::default();
    let mut enc = PngEncoder::new(&mut bytes);
    enc.set_icc_profile(space.profile().to_vec())
        .map_err(|e| IoError::Image(image::ImageError::Unsupported(e)))?;
    enc.write_image(data, width as u32, height as u32, color)?;
    Ok(bytes.0)
}

/// Encodes to 8-bit PNG with NO transfer conversion: the buffer's
/// values become the bytes directly.
///
/// The transform drag's live preview renders a layer's content node on
/// its own, and that node's pixels are already display-referred: the
/// art stack composites between to_display and to_scene. Running them
/// through encode_png's linear-to-sRGB would encode them a second time,
/// and a double-encoded midtone reads as the layer having brightened.
/// Untagged on purpose: the bytes are already in the display's space,
/// and a profile would only invite a second interpretation.
pub fn encode_png_raw(buf: &ImageBuf) -> Result<Vec<u8>, IoError> {
    let _job = Job::admit(memory::sum([memory::bytes(buf.width, buf.height, 1, 48)?, 64 * 1024])?, "image encoding, metadata and output")?;
    let mut data = encode_capacity(buf, 4)?;
    for px in 0..buf.width * buf.height {
        let i = px * 4;
        for c in 0..4 {
            data.push((buf.data[i + c].clamp(0.0, 1.0) * 255.0 + 0.5) as u8);
        }
    }
    let mut bytes = Encoded::default();
    let enc = PngEncoder::new(&mut bytes);
    enc.write_image(&data, buf.width as u32, buf.height as u32, ExtendedColorType::Rgba8)?;
    Ok(bytes.0)
}

/// Decodes a PNG with NO transfer conversion: samples become values
/// directly, the exact inverse of encode_png_raw / encode_png16_raw.
/// For data riding a PNG container (smart-mask and depth rasters),
/// where a linearizing decode would silently bend every stored value.
/// Bit-depth aware: a 16-bit source keeps its precision - a depth
/// plane read back at 8 bits banded every derivative taken of it.
pub fn decode_png_raw(bytes: &[u8]) -> Result<ImageBuf, IoError> {
    decode_samples(bytes, false, 1)
}

/// One 8-bit plane as a grayscale PNG, bytes as they are. The
/// full-resolution matte's container: a 24 MP coverage plane is a byte
/// a pixel here, where encode_png_raw would carry four channels of it.
pub fn encode_png_gray8(data: &[u8], width: usize, height: usize) -> Result<Vec<u8>, IoError> {
    assert_eq!(data.len(), width * height, "one byte a pixel expected");
    let _job = Job::admit(memory::sum([data.len(), 64 * 1024])?, "mask encoding")?;
    let mut bytes = Encoded::default();
    let enc = PngEncoder::new(&mut bytes);
    enc.write_image(data, width as u32, height as u32, ExtendedColorType::L8)?;
    Ok(bytes.0)
}

/// encode_png_gray8's inverse: (width, height, one byte a pixel). A PNG
/// of any other layout is read down to its luminance.
pub fn decode_png_gray8(bytes: &[u8]) -> Result<(usize, usize, Vec<u8>), IoError> {
    let img = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)?;
    let (w, h) = (img.width() as usize, img.height() as usize);
    let _job = Job::admit(memory::bytes(w, h, 1, 1)?, "mask decoding")?;
    Ok((w, h, img.into_luma8().into_raw()))
}

/// encode_png_raw's 16-bit sibling: no transfer conversion, no
/// profile, 65536 levels. The depth plane's container - 8 bits banded
/// the key light's shading ("weird artifact bands
/// everywhere").
pub fn encode_png16_raw(buf: &ImageBuf) -> Result<Vec<u8>, IoError> {
    let _job = Job::admit(memory::sum([memory::bytes(buf.width, buf.height, 1, 48)?, 64 * 1024])?, "image encoding, metadata and output")?;
    let mut data = encode_capacity(buf, 8)?;
    for px in 0..buf.width * buf.height {
        let i = px * 4;
        for c in 0..4 {
            let v = (buf.data[i + c].clamp(0.0, 1.0) * 65535.0).round() as u16;
            data.extend_from_slice(&v.to_ne_bytes());
        }
    }
    let mut bytes = Encoded::default();
    let enc = PngEncoder::new(&mut bytes);
    enc.write_image(&data, buf.width as u32, buf.height as u32, ExtendedColorType::Rgba16)?;
    Ok(bytes.0)
}

/// Encodes to 16-bit sRGB PNG, preserving alpha, with the sRGB profile
/// embedded (iCCP). The archival half of the export panel: a 16-bit file
/// survives a second round of grading that an 8-bit one visibly does
/// not, and PNG is the 16-bit container everything reads. Samples go to
/// the encoder in native byte order, which is what the image crate
/// expects for 16-bit writes; it does the big-endian swap the PNG spec
/// calls for on the way out.
pub fn encode_png16(buf: &ImageBuf) -> Result<Vec<u8>, IoError> {
    encode_png16_in(buf, OutputSpace::Srgb)
}

/// encode_png16 with the colors written in `space` and its profile
/// embedded.
pub fn encode_png16_in(buf: &ImageBuf, space: OutputSpace) -> Result<Vec<u8>, IoError> {
    let m = space.from_working();
    let _job = Job::admit(memory::sum([memory::bytes(buf.width, buf.height, 1, 48)?, 64 * 1024])?, "image encoding, metadata and output")?;
    let mut data = encode_capacity(buf, 8)?;
    for px in 0..buf.width * buf.height {
        let i = px * 4;
        let rgb = OutputSpace::rgb(m, &buf.data[i..i + 3]);
        for c in 0..3 {
            let v = linear_to_srgb(rgb[c]).clamp(0.0, 1.0);
            data.extend_from_slice(&((v * 65535.0).round() as u16).to_ne_bytes());
        }
        let a = (buf.data[i + 3].clamp(0.0, 1.0) * 65535.0).round() as u16;
        data.extend_from_slice(&a.to_ne_bytes());
    }
    png_from_samples(&data, buf.width, buf.height, ExtendedColorType::Rgba16, space)
}

/// Encodes to lossy WebP (8-bit sRGB, alpha kept), quality 1 to 100.
/// Half the bytes of an equivalent JPEG for photographs, which is why
/// the media server serves it and the export panel offers it. No ICC
/// tag: libwebp's simple API has nowhere to put one, and untagged sRGB
/// is what every browser assumes of a WebP anyway.
pub fn encode_webp(buf: &ImageBuf, quality: u8) -> Result<Vec<u8>, IoError> {
    encode_webp_in(buf, quality, OutputSpace::Srgb)
}

/// encode_webp with the colors written in `space`. A wider space is
/// tagged, since nothing would guess it: the profile goes in the
/// extended container's ICCP chunk (resolution.rs). sRGB stays the
/// untagged file it was.
pub fn encode_webp_in(buf: &ImageBuf, quality: u8, space: OutputSpace) -> Result<Vec<u8>, IoError> {
    let m = space.from_working();
    // 6.1 bytes a pixel measured on noise.
    let _job = Job::admit(encode_admission(buf, 8)?, "image encoding, metadata and output")?;
    if buf.width == 0 || buf.height == 0 {
        return Err(IoError::UnsupportedFormat);
    }
    let mut data = encode_capacity(buf, 4)?;
    for px in 0..buf.width * buf.height {
        let i = px * 4;
        let rgb = OutputSpace::rgb(m, &buf.data[i..i + 3]);
        for c in 0..3 {
            data.push(srgb_u8(rgb[c]));
        }
        data.push((buf.data[i + 3].clamp(0.0, 1.0) * 255.0 + 0.5) as u8);
    }
    webp_from_rgba8(&data, buf.width, buf.height, quality, space)
}

/// The WebP of 8-bit RGBA samples in `space`: what encode_webp and a
/// band sink's WebP (band_sink.rs) write.
pub(crate) fn webp_from_rgba8(data: &[u8], width: usize, height: usize, quality: u8, space: OutputSpace) -> Result<Vec<u8>, IoError> {
    let enc = webp::Encoder::from_rgba(data, width as u32, height as u32);
    let encoded = enc.encode(quality.clamp(1, 100) as f32);
    let mut bytes = memory::vector(encoded.len(), 0u8, "WebP encoded output")?;
    bytes.copy_from_slice(&encoded);
    if space != OutputSpace::Srgb {
        resolution::set_webp_profile(&mut bytes, space.profile(), width as u32, height as u32);
    }
    Ok(bytes)
}

/// Encodes to 8-bit sRGB JPEG (no alpha), quality 1 to 100, with the
/// sRGB profile embedded (ICC APP2 segment).
pub fn encode_jpeg(buf: &ImageBuf, quality: u8) -> Result<Vec<u8>, IoError> {
    encode_jpeg_in(buf, quality, OutputSpace::Srgb)
}

/// encode_jpeg with the colors written in `space` and its profile
/// embedded.
pub fn encode_jpeg_in(buf: &ImageBuf, quality: u8, space: OutputSpace) -> Result<Vec<u8>, IoError> {
    // 10.0 bytes a pixel measured on noise.
    let _job = Job::admit(encode_admission(buf, 13)?, "image encoding, metadata and output")?;
    let data = to_u8_in(buf, false, space)?;
    jpeg_from_rgb8(&data, buf.width, buf.height, quality, space)
}

/// The JPEG of 8-bit RGB samples in `space`, `width` by `height`: what
/// encode_jpeg and a band sink's JPEG (band_sink.rs) both write. Since
/// 2026.6 it is the viewer's SIMD encoder (fast_jpeg.rs), the same
/// baseline 4:4:4 JPEG at the same quality as the image crate's, which
/// took about three times as long (219 ms for a 24 MP export); the image
/// crate's stays for a frame libjpeg refuses.
pub(crate) fn jpeg_from_rgb8(data: &[u8], width: usize, height: usize, quality: u8, space: OutputSpace) -> Result<Vec<u8>, IoError> {
    if width > 0 && height > 0 && width <= 65_500 && height <= 65_500 && data.len() >= width * height * 3 {
        if let Ok(bytes) = fast_jpeg::compress(data, width, height, quality, space.profile()) {
            return Ok(bytes);
        }
    }
    jpeg_from_rgb8_scalar(data, width, height, quality, space)
}

/// The image crate's JPEG of the same samples.
pub(crate) fn jpeg_from_rgb8_scalar(data: &[u8], width: usize, height: usize, quality: u8, space: OutputSpace) -> Result<Vec<u8>, IoError> {
    let mut bytes = Encoded::default();
    let mut enc = JpegEncoder::new_with_quality(&mut bytes, quality.clamp(1, 100));
    enc.set_icc_profile(space.profile().to_vec())
        .map_err(|e| IoError::Image(image::ImageError::Unsupported(e)))?;
    enc.write_image(data, width as u32, height as u32, ExtendedColorType::Rgb8)?;
    Ok(bytes.0)
}

/// Sniffs a format from bytes; useful for import filtering.
pub fn detect_format(bytes: &[u8]) -> Option<ImageFormat> {
    image::guess_format(bytes).ok()
}

/// Full-frame pixel dimensions of a source file, upright: what the
/// photograph IS, before any proxy, preview tier or crop touches it.
/// Container headers first (authoritative for JPEG/PNG/TIFF, and no
/// pixel decode), the EXIF tags as the fallback that covers RAW; the
/// EXIF orientation swap makes a portrait read as a portrait, matching
/// every decode path, which applies the rotation to the pixels.
pub fn source_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if exr_passes::is_exr(bytes) {
        return exr_passes::dimensions(bytes);
    }
    let exif = exif::read_exif(bytes);
    // A first IFD marked as a reduced copy is a thumbnail (DNG, NEF and
    // most TIFF-based RAWs), which is all the image crate and EXIF see.
    let dims = dng_jxl::main_frame(bytes)
        .or_else(|| ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok().and_then(|r| r.into_dimensions().ok()))
        .or(match (exif.width, exif.height) {
            (Some(w), Some(h)) => Some((w, h)),
            _ => None,
        })
        // An RW2 fails both: unreadable as an image (Panasonic's magic)
        // and no standard size tags. Its sensor crop borders are the
        // frame, accepted only when they describe a plausible one, since
        // those tag numbers mean nothing in particular elsewhere.
        .or_else(|| {
            let [top, left, bottom, right] = exif.sensor_borders?;
            let (w, h) = (right.checked_sub(left)?, bottom.checked_sub(top)?);
            ((256..30_000).contains(&w) && (256..30_000).contains(&h)).then_some((w, h))
        })?;
    Some(if matches!(exif.orientation, Some(5..=8)) { (dims.1, dims.0) } else { dims })
}

/// The photograph's size for a file on disk, upright, from its header:
/// a RAW the loader develops answers with the develop's own
/// output size (margins trimmed, a SuperCCD unrotated, non-square
/// pixels stretched), which is what the decode hands back; anything
/// else answers as source_dimensions does. The catalog records this
/// before the first full decode, and the viewer and the pixel scale
/// read it until then.
pub fn picture_dimensions(path: &Path, bytes: &[u8]) -> Option<(u32, u32)> {
    #[cfg(feature = "raw")]
    if is_raw_file(path, bytes) {
        if let Ok((w, h)) = heeler_raw::picture_dimensions(bytes) {
            return Some((w as u32, h as u32));
        }
    }
    #[cfg(not(feature = "raw"))]
    let _ = path;
    source_dimensions(bytes)
}

#[cfg(all(test, feature = "raw"))]
mod capture_sharpen_tests;

#[cfg(test)]
mod float_tiff_tests {
    use super::*;

    /// Heeler's 32-bit float TIFF comes back as the numbers it wrote:
    /// linear samples take no transfer on the way in, above 1.0 included.
    #[test]
    fn a_float_tiff_round_trips_its_linear_samples() {
        let mut img = ImageBuf::new(3, 2);
        for (i, px) in img.data.chunks_exact_mut(4).enumerate() {
            px.copy_from_slice(&[0.5, 0.25, 2.0 + i as f32, 1.0]);
        }
        let bytes = encode_tiff32f(&img, crate::FloatTiffOptions { include_alpha: false, dpi: None }).unwrap();
        let back = decode_bytes(&bytes).unwrap();
        for (i, px) in back.data.chunks_exact(4).enumerate() {
            let want = [0.5, 0.25, 2.0 + i as f32];
            for c in 0..3 {
                assert!((px[c] - want[c]).abs() < 1e-5, "px{i} ch{c}: {} vs {}", px[c], want[c]);
            }
        }
        let page = tiff_pages::decode_page(&bytes, 0).unwrap();
        assert!((page.pixel(1, 0)[2] - 3.0).abs() < 1e-5, "the page reader agrees: {:?}", page.pixel(1, 0));
    }
}

/// A small real image for cross-module tests (the exif round-trips
/// encode through the actual JPEG/PNG encoders).
#[cfg(test)]
pub(crate) fn tests_support_image() -> ImageBuf {
    let mut img = ImageBuf::filled(16, 8, [0.2, 0.4, 0.6, 1.0]);
    img.data[0] = 0.9;
    img
}

#[cfg(test)]
mod tests {
    /// A baked DNG whose picture is itself fine noise opens: the noise
    /// test is for a camera's unreadable compression, and a bake is
    /// Heeler's own file (2026-10-08: a max stack of 432 night
    /// frames, baked to DNG, would not open; "unknown photometric
    /// interpretation"). A DNG not of Heeler's making that develops into
    /// noise is still refused, now in words that say so.
    #[test]
    #[cfg(feature = "raw")]
    fn a_bake_of_a_noisy_picture_opens_and_a_noisy_develop_says_why() {
        let dir = tempfile::tempdir().unwrap();
        let mut noise = ImageBuf::new(96, 64);
        let mut seed = 2643u32;
        for y in 0..64 {
            for x in 0..96 {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let v = (seed >> 8) as f32 / (1u32 << 24) as f32;
                noise.set_pixel(x, y, [v, v, v, 1.0]);
            }
        }
        assert!(!develop_looks_sane(&noise), "the fixture fails the noise test, as the star stack did");
        let baked = dir.path().join("MAX_stars.dng");
        let bytes = encode_dng(&noise, None).unwrap();
        std::fs::write(&baked, &bytes).unwrap();
        let full = decode_any(&baked).expect("Heeler's own bake opens");
        assert_eq!((full.width, full.height), (96, 64));
        assert!(decode_preview_at(&baked, RawSourceOpts::default(), 64).is_ok(), "and its preview tier");
        // The same file with the bake's marker renamed is anyone's DNG.
        let mut theirs = bytes.clone();
        let at = theirs.windows(bake::BAKE_CAMERA_MODEL.len()).position(|w| w == bake::BAKE_CAMERA_MODEL.as_bytes()).unwrap();
        theirs[at] = b'N';
        let other = dir.path().join("someone_else.dng");
        std::fs::write(&other, &theirs).unwrap();
        let why = decode_any(&other).unwrap_err().to_string();
        assert!(why.contains("read as noise"), "{why}");
    }

    /// A GoPro GPR's estimate is its frame's, as any Bayer RAW's: the
    /// Rust develop reads the VC-5 tile in place, with no rewritten copy
    /// beside it (which the 26.5.1 review's stack slice once came up short
    /// for, under LibRaw).
    #[test]
    #[cfg(feature = "raw")]
    fn a_gpr_estimate_is_its_frames() {
        let gpr = synthetic_gpr(64, 48, &[0x5a; 512]);
        let mut plain = gpr.clone();
        plain[10 + 12 * 3 + 8] = 1; // the fourth entry, Compression, set to 1: not a GPR
        assert!(heeler_raw::is_gpr(&gpr) && !heeler_raw::is_gpr(&plain));
        let g = estimate_from(&gpr, gpr.len(), true, false).unwrap().unwrap();
        assert_eq!((g.width, g.height), (64, 48));
        let base = memory::sum([memory::bytes(64, 48, 1, 32).unwrap(), gpr.len(), 64 << 10]).unwrap();
        assert_eq!(g.workspace, base + heeler_raw::demosaic_extra_bytes(&gpr));
    }

    /// One IFD shaped like a GPR's: w by h, 16 bits, compression 9
    /// (VC-5), one tile, RGGB, with `tile` as its contents.
    #[cfg(feature = "raw")]
    fn synthetic_gpr(w: u32, h: u32, tile: &[u8]) -> Vec<u8> {
        let tags: [(u16, u16, u32); 9] = [
            (256, 4, w), (257, 4, h), (258, 3, 16), (259, 3, 9), (322, 4, w), (323, 4, h),
            (324, 4, 0), (325, 4, tile.len() as u32), (33422, 1, 0),
        ];
        let tile_at = 8 + 2 + 12 * tags.len() as u32 + 4;
        let mut bytes = b"II*\0".to_vec();
        bytes.extend_from_slice(&8u32.to_le_bytes());
        bytes.extend_from_slice(&(tags.len() as u16).to_le_bytes());
        for (id, kind, value) in tags {
            bytes.extend_from_slice(&id.to_le_bytes());
            bytes.extend_from_slice(&kind.to_le_bytes());
            bytes.extend_from_slice(&(if id == 33422 { 4u32 } else { 1 }).to_le_bytes());
            match (id, kind) {
                (324, _) => bytes.extend_from_slice(&tile_at.to_le_bytes()),
                (33422, _) => bytes.extend_from_slice(&[0, 1, 1, 2]),
                (_, 3) => bytes.extend_from_slice(&[value as u8, (value >> 8) as u8, 0, 0]),
                _ => bytes.extend_from_slice(&value.to_le_bytes()),
            }
        }
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(tile);
        bytes
    }

    /// A damaged GoPro GPR says it is a damaged GPR on every path. It has
    /// no preview to fall back on, and the readers after the develop
    /// misnamed the damage ("JPEG SOF ... 24 bits of precision" from the
    /// full decode, "unknown photometric interpretation" from the
    /// thumbnail, for a GPR cut short).
    #[test]
    #[cfg(feature = "raw")]
    fn a_damaged_gpr_reports_itself_on_every_path() {
        let dir = tempfile::tempdir().unwrap();
        // A GPR's header over a tile that is no VC-5 stream.
        let bytes = synthetic_gpr(64, 48, &[0x5a; 512]);
        assert!(heeler_raw::is_gpr(&bytes));
        let path = dir.path().join("GOPR0001.GPR");
        std::fs::write(&path, &bytes).unwrap();
        for (what, result) in [
            ("decode_any", decode_any(&path)),
            ("preview", decode_preview_at(&path, RawSourceOpts::default(), 64)),
            ("thumbnail", decode_thumbnail(&path)),
        ] {
            let why = result.expect_err(what).to_string();
            assert!(why.contains("GoPro GPR"), "{what}: {why}");
            // As the app's undevelopable test reads it.
            assert!(why.contains("cannot be developed"), "{what}: {why}");
        }
    }

    /// heeler-raw's clipped-sky Canon G11 raw (CC0, from raw.pixls.us).
    #[cfg(feature = "raw")]
    fn clipped_sky() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../heeler-raw/tests/fixtures/IMG_3310.CR2")
    }

    /// A linear DNG in lossless JPEG tiles (Apple ProRAW's kind) is kept
    /// as its file and its rows developed by heeler-raw's linear_dng, the
    /// whole decode's to the bit, under Blend and Clip, upright and
    /// turned; and LibRaw's own kept develop of it is the same.
    #[cfg(all(feature = "raw", target_arch = "aarch64", target_vendor = "apple"))]
    #[test]
    fn a_linear_dng_kept_as_its_file_makes_the_whole_decodes_rows() {
        let pixel = |y: usize, x: usize| -> [u16; 3] {
            let n = ((x as u32).wrapping_mul(2_654_435_761) ^ (y as u32).wrapping_mul(2_246_822_519)) >> 22;
            if (40..60).contains(&x) && (30..50).contains(&y) {
                return [1023, 1023 - (n & 7) as u16, 1010];
            }
            let base = (x * 7 + y * 3) as u32 % 900;
            [(base + n % 60).min(1023) as u16, (base / 2 + n % 40) as u16, ((900 - base) + n % 50).min(1023) as u16]
        };
        let dir = tempfile::tempdir().unwrap();
        for orientation in [1u16, 6] {
            let path = dir.path().join(format!("linear-{orientation}.dng"));
            std::fs::write(&path, heeler_raw::linear_dng::synthetic_dng(150, 101, 64, 48, orientation, pixel)).unwrap();
            for highlight in [2, 0] {
                let opts = RawSourceOpts { highlight, ..RawSourceOpts::default() };
                let whole = decode_any_with(&path, opts).unwrap();
                for linear in [true, false] {
                    heeler_raw::linear_dng::set_enabled(linear);
                    let rows = decode_rows_with(&path, opts).unwrap().expect("kept");
                    heeler_raw::linear_dng::set_enabled(true);
                    assert_eq!(rows.size(), (whole.width, whole.height));
                    let mut made = Vec::new();
                    for y in (0..whole.height).step_by(13) {
                        made.extend_from_slice(&rows.rows(y, (y + 13).min(whole.height)).unwrap().data);
                    }
                    assert!(made.iter().zip(&whole.data).all(|(a, b)| a.to_bits() == b.to_bits()), "orientation {orientation}, highlight {highlight}, linear_dng {linear}");
                }
            }
        }
    }

    /// A band's Blend weight is clipped_weight's rows for that band, at
    /// the frame's edges and away from them, from the Clip rows seven
    /// past the band each way.
    #[cfg(feature = "raw")]
    #[test]
    fn a_bands_blend_weight_is_the_whole_frames() {
        let (w, h) = (37usize, 61usize);
        let mut rgb = vec![0u16; w * h * 3];
        for (i, v) in rgb.iter_mut().enumerate() {
            let n = (i as u32).wrapping_mul(2_654_435_761) >> 20;
            *v = if n % 23 == 0 { 65535 } else { (n % 60000) as u16 };
        }
        let image = heeler_raw::SensorImage { width: w, height: h, rgb: rgb.clone(), headroom: 1.0, sensor_data: false, wide: false };
        let whole = clipped_weight(&image).expect("enough clips");
        for (y0, y1) in [(0usize, h), (0, 1), (0, 9), (5, 17), (20, 21), (52, h), (60, h), (30, 45)] {
            let (a, b) = (y0.saturating_sub(7), (y1 + 7).min(h));
            let band = clipped_weight_rows(&rgb[a * w * 3..b * w * 3], a, w, h, y0, y1);
            assert_eq!(band, whole[y0 * w..y1 * w], "rows {y0}..{y1}");
        }
    }

    /// The Clip and Blend develops run side by side when the budget holds
    /// both, and one after the other when it holds one: the same frame to
    /// the bit either way, and the same as the two develops run alone. A
    /// develop asked to stop before it starts stops.
    #[cfg(feature = "raw")]
    #[test]
    fn the_blend_develops_side_by_side_are_the_serial_ones() {
        use std::sync::atomic::AtomicBool;
        let bytes = std::fs::read(clipped_sky()).unwrap();
        let dev = heeler_raw::DevelopOpts { highlight: 2, ..heeler_raw::DevelopOpts::default() };
        let alone_clip = heeler_raw::decode_sensor_with(&bytes, heeler_raw::DevelopOpts { highlight: 0, ..dev }).unwrap();
        let alone_blend = heeler_raw::decode_sensor_with(&bytes, dev).unwrap();
        let one = heeler_raw::develop_bytes(&bytes, dev).unwrap();
        let check = |what: &str, (clip, blend): (heeler_raw::SensorImage, Option<(Vec<u8>, heeler_raw::SensorImage)>)| {
            assert_eq!(clip.rgb, alone_clip.rgb, "{what}: the Clip develop");
            let (weight, blend) = blend.expect("the sky clips");
            assert_eq!(Some(weight), clipped_weight(&alone_clip), "{what}: the weight");
            assert_eq!(blend.rgb, alone_blend.rgb, "{what}: the Blend develop");
        };
        check("side by side", clip_and_blend(&bytes, dev).unwrap());
        // Room for one develop and a little: the pair is refused and the
        // develops run one after the other.
        check("one at a time", memory::with_budget(one + one / 2, || clip_and_blend(&bytes, dev).unwrap()));
        let stopped = AtomicBool::new(true);
        assert!(matches!(heeler_raw::decode_sensor_until(&bytes, dev, &stopped), Err(heeler_raw::RawError::Cancelled)));
    }

    /// A full-size Blend develop is the Clip develop away from clipping,
    /// pixel for pixel (the 26.5.1 review of the Blend default: a plain
    /// Blend develop changed texture well below white, up to 0.15 in a
    /// channel, through LibRaw's scaled demosaic), and in the blown sky it
    /// is Blend's: neutral, with what the other channels saw.
    #[test]
    #[cfg(feature = "raw")]
    fn a_blend_develop_is_the_clip_develop_away_from_clipping() {
        let path = clipped_sky();
        // Unsharpened, so a glint sharpening pulls under white is still
        // found where the develop finds it.
        let plain = RawSourceOpts { capture_sharpen: 0, ..Default::default() };
        let clip = decode_any_with(&path, RawSourceOpts { highlight: 0, ..plain }).unwrap();
        let blend = decode_any_with(&path, plain).unwrap();
        assert_eq!(RawSourceOpts::default().highlight, 2, "Blend is the default");
        assert_eq!((clip.width, clip.height), (blend.width, blend.height));
        let (w, h) = (clip.width, clip.height);
        let at_white: Vec<bool> = (0..w * h).map(|i| clip.data[i * 4..i * 4 + 3].iter().any(|v| *v >= 0.979)).collect();
        // Far from clipping: past the blend's reach (grown and feathered,
        // ten pixels) and capture sharpening's, with room to spare.
        const FAR: usize = 24;
        let spread = |src: &[bool], horizontal: bool| -> Vec<bool> {
            let mut out = vec![false; w * h];
            for y in 0..h {
                for x in 0..w {
                    if src[y * w + x] {
                        if horizontal {
                            for xx in x.saturating_sub(FAR)..=(x + FAR).min(w - 1) { out[y * w + xx] = true; }
                        } else {
                            for yy in y.saturating_sub(FAR)..=(y + FAR).min(h - 1) { out[yy * w + x] = true; }
                        }
                    }
                }
            }
            out
        };
        let near = spread(&spread(&at_white, true), false);
        let mut compared = 0usize;
        for i in (0..w * h).filter(|i| !near[*i]) {
            assert_eq!(clip.data[i * 4..i * 4 + 3], blend.data[i * 4..i * 4 + 3], "pixel ({}, {}) away from clipping", i % w, i / w);
            compared += 1;
        }
        assert!(compared * 2 > w * h, "compared {compared} of {} pixels", w * h);
        // The blown sky: Blend's, so it varies where Clip is flat, and it
        // stays neutral.
        let sky: Vec<usize> = (0..w * h).filter(|i| clip.data[i * 4..i * 4 + 3].iter().all(|v| *v >= 0.98)).collect();
        assert!(sky.len() * 10 > w * h, "the fixture's sky is at white");
        let spread_of = |img: &ImageBuf| {
            let g: Vec<f64> = sky.iter().map(|i| img.data[i * 4 + 1] as f64).collect();
            let mean = g.iter().sum::<f64>() / g.len() as f64;
            (g.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / g.len() as f64).sqrt()
        };
        assert!(spread_of(&blend) > 10.0 * spread_of(&clip).max(1e-4), "Blend brings back what the sky held: {} against {}", spread_of(&blend), spread_of(&clip));
        let mean = |c: usize| sky.iter().map(|i| blend.data[i * 4 + c] as f64).sum::<f64>() / sky.len() as f64;
        let (r, g, b) = (mean(0), mean(1), mean(2));
        let top = r.max(g).max(b);
        assert!([r, g, b].iter().all(|c| c / top > 0.94), "the blown sky stays neutral: {r:.3} {g:.3} {b:.3}");
    }

    /// heeler-raw's real HERO7 Black GPR (CC0, from raw.pixls.us).
    #[cfg(feature = "raw")]
    fn real_gpr() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../heeler-raw/tests/fixtures/GOPR0055.GPR")
    }

    /// A real GPR opens on every path a photograph takes: the library's
    /// thumbnail, the preview tier, the full develop and the EXIF.
    #[test]
    #[cfg(feature = "raw")]
    fn a_real_gpr_opens_on_every_path() {
        let path = real_gpr();
        let full = decode_any(&path).unwrap();
        assert_eq!((full.width.max(full.height), full.width.min(full.height)), (4000, 3000));
        let preview = decode_preview_at(&path, RawSourceOpts::default(), 1024).unwrap();
        assert!(preview.width.max(preview.height) >= 1024, "{}x{}", preview.width, preview.height);
        let thumb = decode_thumbnail(&path).unwrap();
        assert!(thumb.width > 0 && thumb.height > 0);
        let camera = read_exif(&std::fs::read(&path).unwrap()).camera().unwrap_or_default();
        assert!(camera.contains("HERO7"), "{camera}");
    }

    /// A stack lends each frame a fixed slice, the estimate's retained
    /// frame plus its workspace (stack_render's per_frame, unaligned), and
    /// a real GPR develops inside it (the 26.5.1 review's full-size GPR
    /// stack); in a slice of four bytes a pixel, far under what any
    /// develop holds, it is refused. The refusal was a quarter of the
    /// slice, but the workspace grows with the machine's cores: here a
    /// quarter fell 10 MiB short of the develop's 150, and on a Windows
    /// machine with more cores it was enough and the develop went ahead.
    #[test]
    #[cfg(feature = "raw")]
    fn a_real_gpr_develops_inside_a_stack_frames_slice() {
        let path = real_gpr();
        let est = probe_memory(&path).unwrap().unwrap();
        assert_eq!((est.width, est.height), (4000, 3000));
        let per_frame = memory::sum([est.retained, est.workspace]).unwrap();
        let develop = |slice: usize| {
            memory::with_budget(64 << 30, || {
                let job = Job::admit(slice, "test stack").unwrap();
                job.worker(slice).run(|| decode_any_scene_linear(&path, RawSourceOpts::default()).map(|img| (img.width, img.height)))
            })
        };
        let (w, h) = develop(per_frame).unwrap();
        assert_eq!((w.max(h), w.min(h)), (4000, 3000));
        let short = develop(memory::bytes(est.width, est.height, 1, 4).unwrap()).unwrap_err().to_string();
        assert!(memory::is_refusal(&short), "{short}");
    }

    #[test]
    #[cfg(feature = "raw")]
    fn review_scene_linear_white_is_independent_of_the_brightest_sample() {
        let dir = tempfile::tempdir().unwrap();
        let opts = RawSourceOpts {
            capture_sharpen: 0,
            ..Default::default()
        };
        let mut outputs = Vec::new();
        for top in [0.82, 1.0] {
            let mut frame = ImageBuf::filled(64, 32, [0.2, 0.2, 0.2, 1.0]);
            for y in 0..8 {
                for x in 0..8 {
                    frame.set_pixel(x, y, [top, top, top, 1.0]);
                }
            }
            let path = dir.path().join(format!("white-{top}.dng"));
            std::fs::write(&path, encode_dng(&frame, None).unwrap()).unwrap();
            let full = decode_any_scene_linear(&path, opts).unwrap();
            let preview = decode_preview_scene_linear_at(&path, opts, 32).unwrap();
            eprintln!(
                "WHITEINDEPENDENCE top={top} full={:?} preview={:?}",
                full.pixel(32, 16),
                preview.pixel(preview.width / 2, preview.height / 2)
            );
            for img in [&full, &preview] {
                for c in 0..3 {
                    assert!((img.pixel(img.width / 2, img.height / 2)[c] - 0.2).abs() < 0.001);
                }
            }
            outputs.push(full.pixel(32, 16));
        }
        assert_eq!(outputs[0], outputs[1]);
    }

    /// A RAW file the develop does not read says so, in the develop and
    /// the preview alike, rather than showing whatever else the file
    /// holds as though it were the develop.
    #[test]
    #[cfg(feature = "raw")]
    fn a_raw_the_develop_does_not_read_says_so() {
        // The shipped build's answer; with LibRaw built in (a workspace
        // run) LibRaw answers after the Rust develop declines.
        if heeler_raw::LIBRAW_BUILT {
            eprintln!("LibRaw is built in; this holds the build without it (cargo test -p heeler-io --features raw)");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("unknown.dng");
        let mut bytes = encode_dng(&ImageBuf::filled(64, 32, [0.5, 0.5, 0.5, 1.0]), None).unwrap();
        // Compression (259) set to a code no reader knows.
        let at = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        let count = u16::from_le_bytes(bytes[at..at + 2].try_into().unwrap()) as usize;
        let entry = (0..count).map(|k| at + 2 + k * 12).find(|&i| u16::from_le_bytes(bytes[i..i + 2].try_into().unwrap()) == 259).unwrap();
        bytes[entry + 8..entry + 10].copy_from_slice(&99u16.to_le_bytes());
        std::fs::write(&path, &bytes).unwrap();
        for (what, result) in [("develop", decode_any(&path).map(|_| ())), ("preview", decode_preview_at(&path, RawSourceOpts::default(), 64).map(|_| ()))] {
            let why = result.expect_err(what).to_string();
            assert!(why.contains("format is not supported yet"), "{what}: {why}");
        }
    }

    #[test]
    #[cfg(feature = "raw")]
    fn a_raw_no_reader_knows_says_so_as_a_raw() {
        if heeler_raw::LIBRAW_BUILT {
            eprintln!("LibRaw is built in; this holds the build without it (cargo test -p heeler-io --features raw)");
            return;
        }
        // No container the develop knows and no picture the image readers
        // find (a Minolta RD175's .mdc, an action camera's .raw): the
        // error is about the RAW, not "the image format could not be
        // determined".
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("unknown.mdc");
        std::fs::write(&path, vec![0x5Au8; 64 * 1024]).unwrap();
        for (what, result) in [("develop", decode_any(&path).map(|_| ())), ("preview", decode_preview_at(&path, RawSourceOpts::default(), 64).map(|_| ()))] {
            let why = result.expect_err(what).to_string();
            assert!(why.contains("RAW file's format is not supported yet"), "{what}: {why}");
        }
    }

    #[test]
    #[cfg(feature = "raw")]
    fn a_camera_without_calibrations_is_said_to_be_the_camera() {
        // Either table the camera is missing from: most formats find the
        // frame's geometry first, so a new camera's CR3, RAF, NEF, ORF or
        // RW2 is turned away there.
        for missing in ["a camera without calibrations", "a camera and frame size without geometry"] {
            let why = declined_raw(&heeler_raw::RawError::Unsupported(missing.into())).unwrap().to_string();
            assert!(why.contains("this camera is not supported yet") && why.contains("cannot be developed"), "{missing}: {why}");
        }
    }

    #[test]
    fn a_preview_tier_refuses_a_thumbnail_as_the_develop_does() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("merge_HDR.dng");
        std::fs::write(&path, thumbnail_first_dng((4000, 3000))).unwrap();
        match decode_preview_at(&path, RawSourceOpts::default(), 1600) {
            Ok(img) => panic!("a {} x {} thumbnail was shown as the preview", img.width, img.height),
            Err(e) => {
                let words = e.to_string();
                assert!(words.contains("4000 x 3000") && words.contains("160 x 120"), "{words}");
            }
        }
    }

    #[test]
    #[cfg(feature = "raw")]
    fn review_linear_dng_levels_define_black_and_white_before_stacking() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("levels.dng");
        let source = encode_dng(&ImageBuf::filled(64, 32, [0.5, 0.5, 0.5, 1.0]), None).unwrap();
        let opts = RawSourceOpts {
            capture_sharpen: 0,
            ..Default::default()
        };
        for (black, white, want) in [
            (0u32, 65535u32, 0.5f32),
            (0, 32767, 1.0),
            (0, 131070, 0.5),
            (16384, 65535, 1.0 / 3.0),
            (49151, 65535, 0.0),
        ] {
            let mut bytes = source.clone();
            let at = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
            let count = u16::from_le_bytes(bytes[at..at + 2].try_into().unwrap()) as usize;
            for k in 0..count {
                let i = at + 2 + k * 12;
                let tag = u16::from_le_bytes(bytes[i..i + 2].try_into().unwrap());
                if tag == 50714 || tag == 50717 {
                    bytes[i + 8..i + 12]
                        .copy_from_slice(&(if tag == 50714 { black } else { white }).to_le_bytes());
                }
            }
            std::fs::write(&path, bytes).unwrap();
            let got = decode_any_scene_linear(&path, opts).unwrap().pixel(32, 16);
            // The stored sample is half scale. White at half scale clips
            // it; black at .25 gives (.5-.25)/(.75), and black at .75 clips
            // it to zero. LibRaw caps a white above 16-bit storage to 65535:
            // that synthetic tag does not turn this sample into .25.
            for c in 0..3 {
                assert!(
                    (got[c] - want).abs() < 0.001,
                    "black={black} white={white}: {got:?}"
                );
            }
            eprintln!("DNGLEVEL black={black} white={white} expected={want} got={got:?}");
        }
    }

    #[test]
    fn review_scene_linear_raw_does_not_fall_back_to_a_rendered_preview() {
        let dir=tempfile::tempdir().unwrap();
        let path=dir.path().join("unsupported.dng");
        let mut image=ImageBuf::new(64,48);
        for y in 0..48 {for x in 0..64 {image.set_pixel(x,y,[(x%7) as f32/7.0,(y%5) as f32/5.0,((x+y)%11) as f32/11.0,1.0]);}}
        let jpeg=encode_jpeg(&image,95).unwrap(); assert!(jpeg.len()>1024);
        let mut container=vec![0xAB;9000]; container.extend_from_slice(&jpeg);
        std::fs::write(&path,container).unwrap();
        // Viewing can use the finished embedded JPEG. A sensor-light merge
        // must report the failed develop instead of silently weighting it.
        assert!(decode_any(&path).is_ok());
        assert!(decode_preview_at(&path,RawSourceOpts::default(),32).is_ok());
        assert!(decode_any_scene_linear(&path,RawSourceOpts::default()).is_err());
        assert!(decode_preview_scene_linear_at(&path,RawSourceOpts::default(),32).is_err());
    }

    #[test]
    fn review_scene_linear_preview_refuses_a_thumbnail_ifd() {
        let dir=tempfile::tempdir().unwrap(); let path=dir.path().join("unsupported.dng");
        std::fs::write(&path,thumbnail_first_dng((4000,3000))).unwrap();
        assert!(decode_preview_scene_linear_at(&path,RawSourceOpts::default(),2048).is_err());
    }

    /// The catalog decides what a folder scan shows and this crate decides
    /// what develops; a raw extension on one list and not the other is a
    /// camera the app silently cannot see.
    #[test]
    fn every_raw_extension_is_indexed_by_the_catalog() {
        for ext in super::RAW_EXTENSIONS {
            assert!(
                heeler_catalog::SUPPORTED_EXTENSIONS.contains(ext),
                "{ext} develops as a RAW but the catalog never lists it"
            );
        }
    }

    use super::*;

    /// A DNG-shaped file: a 160 by 120 RGB thumbnail in the first IFD
    /// and, in a SubIFD, the photograph at `full` pixels in an encoding
    /// nothing here reads (deflate-compressed float, tag 8, with junk
    /// for pixels), the way one RAW editor's HDR merge arrives. Little
    /// endian, entries in tag order, arrays out of line.
    fn thumbnail_first_dng(full: (u32, u32)) -> Vec<u8> {
        fn entry(out: &mut Vec<u8>, tag: u16, kind: u16, count: u32, value: u32) {
            out.extend_from_slice(&tag.to_le_bytes());
            out.extend_from_slice(&kind.to_le_bytes());
            out.extend_from_slice(&count.to_le_bytes());
            out.extend_from_slice(&value.to_le_bytes());
        }
        let (tw, th) = (160u32, 120u32);
        let thumb: Vec<u8> = (0..tw * th).flat_map(|i| [(i % 251) as u8, 200u8, 90u8]).collect();
        let junk = vec![0x5au8; 4096];
        // Layout: header, IFD0 (10 entries), IFD1 (11 entries), then the
        // out-of-line arrays and the two pixel blobs.
        let ifd0_at = 8usize;
        let ifd0_len = 2 + 10 * 12 + 4;
        let ifd1_at = ifd0_at + ifd0_len;
        let ifd1_len = 2 + 11 * 12 + 4;
        let arrays_at = ifd1_at + ifd1_len;
        let bits8_at = arrays_at; // 3 shorts: 8,8,8
        let bits16_at = bits8_at + 6; // 3 shorts: 16,16,16
        let fmt_at = bits16_at + 6; // 3 shorts: 3,3,3
        let dng_version_at = fmt_at + 6; // 4 bytes
        let thumb_at = dng_version_at + 4;
        let junk_at = thumb_at + thumb.len();
        let mut out = Vec::new();
        out.extend_from_slice(b"II");
        out.extend_from_slice(&42u16.to_le_bytes());
        out.extend_from_slice(&(ifd0_at as u32).to_le_bytes());
        // IFD0: the thumbnail, marked reduced, naming the SubIFD.
        out.extend_from_slice(&10u16.to_le_bytes());
        entry(&mut out, 254, 4, 1, 1);
        entry(&mut out, 256, 4, 1, tw);
        entry(&mut out, 257, 4, 1, th);
        entry(&mut out, 258, 3, 3, bits8_at as u32);
        entry(&mut out, 259, 3, 1, 1);
        entry(&mut out, 262, 3, 1, 2);
        entry(&mut out, 273, 4, 1, thumb_at as u32);
        entry(&mut out, 277, 3, 1, 3);
        entry(&mut out, 279, 4, 1, thumb.len() as u32);
        entry(&mut out, 330, 4, 1, ifd1_at as u32);
        out.extend_from_slice(&0u32.to_le_bytes());
        // IFD1: the photograph, LinearRaw, float, deflate, unreadable.
        out.extend_from_slice(&11u16.to_le_bytes());
        entry(&mut out, 254, 4, 1, 0);
        entry(&mut out, 256, 4, 1, full.0);
        entry(&mut out, 257, 4, 1, full.1);
        entry(&mut out, 258, 3, 3, bits16_at as u32);
        entry(&mut out, 259, 3, 1, 8);
        entry(&mut out, 262, 3, 1, 34892);
        entry(&mut out, 273, 4, 1, junk_at as u32);
        entry(&mut out, 277, 3, 1, 3);
        entry(&mut out, 278, 4, 1, full.1);
        entry(&mut out, 279, 4, 1, junk.len() as u32);
        entry(&mut out, 339, 3, 3, fmt_at as u32);
        out.extend_from_slice(&0u32.to_le_bytes());
        assert_eq!(out.len(), arrays_at);
        for v in [8u16, 8, 8, 16, 16, 16, 3, 3, 3] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&[1, 4, 0, 0]);
        assert_eq!(out.len(), thumb_at);
        out.extend_from_slice(&thumb);
        out.extend_from_slice(&junk);
        out
    }

    /// A DNG whose photograph no decoder here can read must not put its
    /// thumbnail on screen as the photograph: the largest frame the file
    /// declares is the picture's size, a decode a fraction of it is a
    /// reduced copy, and with no embedded preview to stand in the file
    /// is refused in words that name both sizes.
    #[test]
    fn a_dng_whose_main_image_cannot_be_read_is_refused_not_shown_as_its_thumbnail() {
        let bytes = thumbnail_first_dng((4000, 3000));
        assert_eq!(largest_frame(&bytes), Some((4000, 3000)), "the SubIFD's size, not the first IFD's");
        // The header probe the catalog records reads it the same way.
        assert_eq!(source_dimensions(&bytes), Some((4000, 3000)));
        let thumb = decode_bytes(&bytes).expect("the image crate reads the first IFD");
        assert_eq!((thumb.width, thumb.height), (160, 120));
        assert_eq!(reduced_copy_of(&thumb, &bytes), Some((4000, 3000)));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("merge_HDR.dng");
        std::fs::write(&path, &bytes).unwrap();
        match decode_any(&path) {
            Ok(img) => panic!("a {} x {} thumbnail was shown as the photograph", img.width, img.height),
            Err(e) => {
                let words = e.to_string();
                assert!(words.contains("4000 x 3000") && words.contains("160 x 120"), "{words}");
            }
        }
        // A file whose first IFD IS the photograph is not a reduced copy.
        let whole = encode_tiff16(&tests_support_image()).unwrap();
        assert_eq!(largest_frame(&whole), Some((16, 8)));
        assert_eq!(reduced_copy_of(&decode_bytes(&whole).unwrap(), &whole), None);
        // Nor is a DNG this app baked, whose only IFD is the picture.
        let baked = encode_dng(&tests_support_image(), None).unwrap();
        assert_eq!(largest_frame(&baked), Some((16, 8)));
    }

    const EPS: f32 = 1e-4;

    /// Every decode failure names the file it was about.
    ///
    /// On `io error: No such file or directory (os error 2)` in the
    /// console: "What file? I don't know where to look to even
    /// understand how to fix this. It should show me the expected file
    /// path." Everything above this crate has thrown the path away by
    /// then, so it has to be added here or nowhere.
    #[test]
    fn decode_refusal_names_the_file_and_releases_its_reservation() {
        // The thread name carries "::", which Windows refuses in a file name.
        let thread = std::thread::current().name().unwrap_or("decode").replace("::", "-");
        let path = std::env::temp_dir().join(format!("heeler-memory-{}-{}.png", std::process::id(), thread));
        let pixels = ImageBuf::filled(16, 16, [0.2, 0.4, 0.6, 1.0]);
        std::fs::write(&path, encode_png(&pixels).unwrap()).unwrap();
        memory::with_budget(4096, || {
            let before = memory::budget().available();
            let error = decode_file(&path).unwrap_err().to_string();
            assert!(error.contains("Not enough memory"), "{error}");
            assert!(error.contains(path.to_str().unwrap()));
            assert_eq!(memory::budget().available(), before);
        });
        // Temporary test fixture only, never a photograph.
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_tiffs_alpha_survives_decode_into_the_fourth_sample() {
        // 26.3 Phase 6, step 1: evidence before change. A TIFF's fourth
        // sample must land in ImageBuf.data[..][3] through the whole
        // decode_any path, ingest included.
        let mut img = ImageBuf::filled(4, 2, [0.2, 0.4, 0.6, 1.0]);
        img.data[3] = 0.25;
        img.data[7] = 0.75;
        let bytes = bake::encode_tiff16(&img).unwrap();
        let path = std::env::temp_dir().join(format!("heeler-alpha-{}.tif", std::process::id()));
        std::fs::write(&path, &bytes).unwrap();
        let back = decode_any(&path).unwrap();
        // Temporary test fixture only, never a photograph.
        std::fs::remove_file(&path).unwrap();
        assert!((back.data[3] - 0.25).abs() < 0.01, "alpha 0.25: {}", back.data[3]);
        assert!((back.data[7] - 0.75).abs() < 0.01, "alpha 0.75: {}", back.data[7]);
        // And the color still ingests: the red channel moved through the
        // sRGB round trip rather than passing the linear number through.
        assert!((back.data[0] - 0.2).abs() < 0.01, "red: {}", back.data[0]);
    }

    #[test]
    fn a_scene_linear_jpeg_refuses_an_encoded_space_memory_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stripes.jpg");
        let mut src = ImageBuf::new(256, 128);
        for y in 0..128 { for x in 0..256 { let v = (x % 2) as f32; src.set_pixel(x, y, [v, v, v, 1.0]); } }
        std::fs::write(&path, encode_jpeg(&src, 100).unwrap()).unwrap();
        let result = memory::with_budget(700 << 10, || decode_preview_scene_linear_at(&path, RawSourceOpts::default(), 64));
        assert!(result.is_err(), "a native reduced JPEG averages encoded values");
        assert!(memory::is_refusal(&result.unwrap_err().to_string()));
    }

    #[test]
    fn scene_linear_jpeg_preview_is_bit_exact_with_full_decode_then_area() {
        let dir = tempfile::tempdir().unwrap();
        let mut inputs = Vec::new();
        for (w, h) in [(57, 31), (65, 1), (1, 67), (64, 32)] {
            let rgb: Vec<u8> = (0..w * h * 3).map(|i| ((i * 73 + i / 7) % 256) as u8).collect();
            let mut bytes = Vec::new();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 95)
                .encode(&rgb, w, h, image::ExtendedColorType::Rgb8).unwrap();
            assert!(input_color::jpeg_profile(&mut Cursor::new(&bytes)).unwrap().is_none());
            inputs.push(bytes);
        }
        let payload = b"ICC_PROFILE\0\x01\x01not a profile";
        let mut malformed = vec![255, 216, 255, 226];
        malformed.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
        malformed.extend_from_slice(payload);
        malformed.extend_from_slice(&inputs[0][2..]);
        inputs.push(malformed);
        inputs.push(encode_jpeg(&ImageBuf::filled(57, 31, [0.2, 0.4, 0.6, 1.0]), 95).unwrap());
        for name in ["stack-progressive.jpg", "stack-gray.jpg", "stack-cmyk.jpg"] {
            inputs.push(std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name)).unwrap());
        }
        for orientation in 2..=8 {
            inputs.push(std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("tests/fixtures/stack-orientation-{orientation}.jpg"))).unwrap());
        }
        for (i, bytes) in inputs.iter().enumerate() {
            let path = dir.path().join(format!("area-{i}.jpg"));
            std::fs::write(&path, bytes).unwrap();
            let full = decode_any_scene_linear(&path, RawSourceOpts::default()).unwrap();
            for edge in [0, 1, 7, 16, 128] {
                let want = heeler_engine::downscale::downscale_area(&full, edge);
                let decoded = decode_preview_scene_linear_at(&path, RawSourceOpts::default(), edge).unwrap();
                let got = heeler_engine::downscale::downscale_area(&decoded, edge);
                assert_eq!((got.width, got.height), (want.width, want.height), "input {i}, edge {edge}");
                for (a, b) in got.data.iter().zip(&want.data) {
                    assert_eq!(a.to_bits(), b.to_bits(), "input {i}, edge {edge}");
                }
            }
        }
    }

    #[test]
    #[ignore = "set HEELER_JPEG to a read-only footage member for decoder stage timing"]
    fn a_real_jpeg_reports_native_color_and_area_cost() {
        let path = std::env::var("HEELER_JPEG").expect("set HEELER_JPEG");
        let bytes = std::fs::read(path).unwrap();
        for _ in 0..5 {
            let start = std::time::Instant::now();
            let (w, h, rgb) = fast_jpeg::decode_reduced(&bytes, 0).unwrap().unwrap();
            let native = start.elapsed();
            let start = std::time::Instant::now();
            let mut full = ImageBuf::new(w, h);
            let profile = input_color::jpeg_profile(&mut Cursor::new(&bytes));
            ingest_jpeg_rgb8(&mut full, &rgb, profile.as_ref().map(|p| p.as_deref()).map_err(|e| *e));
            let color = start.elapsed();
            let start = std::time::Instant::now();
            let reduced = heeler_engine::downscale::downscale_area(&full, 2048);
            eprintln!("JPEG stages native={:.4}s color={:.4}s area={:.4}s, {}x{}", native.as_secs_f64(), color.as_secs_f64(), start.elapsed().as_secs_f64(), reduced.width, reduced.height);
        }
    }

    #[test]
    fn native_jpeg_rgb8_color_is_bit_exact_for_every_sample_and_profile_path() {
        let rgb: Vec<u8> = (0..256).flat_map(|v| [v as u8, (255 - v) as u8, (v * 73 % 256) as u8]).collect();
        for profile in [Ok(None), Ok(Some(srgb_profile())), Err("test malformed JPEG profile")] {
            let mut want = ImageBuf::new(256, 1);
            for (dest, px) in want.data.chunks_exact_mut(4).zip(rgb.chunks_exact(3)) {
                for c in 0..3 { dest[c] = px[c] as f32 / 255.0; }
                dest[3] = 1.0;
            }
            input_color::ingest(&mut want, profile);
            let mut got = ImageBuf::new(256, 1);
            ingest_jpeg_rgb8(&mut got, &rgb, profile);
            for (got, want) in got.data.iter().zip(&want.data) {
                assert_eq!(got.to_bits(), want.to_bits());
            }
            assert!(got.data.chunks_exact(4).all(|p| p[3] == 1.0));
        }
    }

    #[test]
    fn reduced_jpeg_color_conversion_is_admitted_before_its_float_frame() {
        let jpeg = encode_jpeg(&ImageBuf::filled(256, 128, [0.2, 0.4, 0.6, 1.0]), 95).unwrap();
        let result = memory::with_budget(1 << 20, || memory::catch(|| {
            let _job = Job::admit(0, "test preview").unwrap();
            decode_jpeg_reduced(&jpeg, 64)
        }));
        let image = result.unwrap().unwrap().unwrap();
        assert_eq!((image.width, image.height), (64, 32));
    }

    #[test]
    fn decoder_limits_include_the_outer_jobs_reserved_memory() {
        let encoded = encode_png(&ImageBuf::new(16, 16)).unwrap();
        memory::with_budget(16_000, || {
            let _job = Job::admit(15_500, "whole export").unwrap();
            let img = decode_bytes(&encoded).unwrap();
            assert_eq!((img.width, img.height), (16, 16));
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn native_preview_fallback_reduces_before_allocation_and_names_the_reason() {
        let path = std::env::temp_dir().join(format!("heeler-native-memory-{}.png", std::process::id()));
        std::fs::write(&path, encode_png(&ImageBuf::filled(64, 64, [0.2, 0.4, 0.6, 1.0])).unwrap()).unwrap();
        memory::with_budget(100_000, || {
            let _ = memory::take_preview_notice();
            let img = decode_preview_at(&path, RawSourceOpts::default(), 4).unwrap();
            assert_eq!((img.width, img.height), (4, 4));
            let notice = memory::take_preview_notice().unwrap();
            assert!(notice.contains("reduced native decode"));
            assert!(notice.contains(path.to_str().unwrap()));
            assert!(memory::take_preview_notice().is_none());
        });
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn recipe_preview_estimates_retained_tier_pixels_and_one_native_workspace() {
        let estimate = DecodeEstimate { width: 6000, height: 4000, retained: 384_000_000, workspace: 768_000_000, encoded: 1000 };
        let (large, _) = estimate.preview(2048).unwrap();
        let (small, workspace) = estimate.preview(1024).unwrap();
        assert!(large > small * 3);
        assert!(small < estimate.retained / 20);
        assert_eq!(workspace, estimate.retained + small + 2000);
    }

    #[test]
    fn integer_and_float_samples_keep_their_values_and_alpha() {
        let pixels = ImageBuf::filled(3, 2, [0.1, 0.4, 0.9, 0.3]);
        let decoded = decode_png_raw(&encode_png16_raw(&pixels).unwrap()).unwrap();
        for (a, b) in pixels.data.iter().zip(decoded.data.iter()) { assert!((a - b).abs() < 0.00002); }
    }

    #[test]
    fn a_decode_failure_says_which_file() {
        let missing = std::path::Path::new("/nowhere/at/all/DSC_04871.NEF");
        for e in [
            decode_file(missing).unwrap_err(),
            decode_any(missing).unwrap_err(),
            decode_preview(missing).unwrap_err(),
            decode_thumbnail(missing).unwrap_err(),
        ] {
            let msg = e.to_string();
            assert!(msg.contains("/nowhere/at/all/DSC_04871.NEF"), "{msg}");
            // The reason survives beside the path: the app's own
            // "has it moved?" check reads these words.
            assert!(msg.to_lowercase().contains("no such file"), "{msg}");
            // And the path is last, so a caller can append the whole
            // thing to a sentence and it still reads as one.
            assert!(msg.ends_with("/nowhere/at/all/DSC_04871.NEF"), "{msg}");
        }
    }

    /// A file that exists and is not an image fails the same way. The
    /// unnamed "unsupported or unrecognized image format" was the same
    /// complaint waiting to be filed a second time.
    #[test]
    fn a_format_failure_says_which_file_too() {
        let dir = std::env::temp_dir().join("heeler-io-not-an-image");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("notes.txt");
        std::fs::write(&f, b"this is not a photograph").unwrap();
        let msg = decode_any(&f).unwrap_err().to_string();
        assert!(msg.contains("notes.txt"), "{msg}");
        std::fs::remove_file(&f).ok();
    }

    /// Naming it twice would read as a stutter, so it does not.
    #[test]
    fn a_path_is_named_once_however_many_layers_it_crosses() {
        let p = std::path::Path::new("/nowhere/DSC.NEF");
        let once = naming(p, IoError::UnsupportedFormat);
        let twice = naming(p, once);
        assert_eq!(twice.to_string().matches("/nowhere/DSC.NEF").count(), 1);
    }

    /// ICC finding 's other half: whatever the graph delivers, the encode
    /// conversion itself must fail safe. Above-white clamps to 255,
    /// below-black to 0, and neither wraps, NaNs, or panics: the ceiling
    /// is a wall, not an overflow.
    #[test]
    fn encode_conversion_clamps_out_of_range_data_safely() {
        let mut img = ImageBuf::new(3, 1);
        img.set_pixel(0, 0, [4.0, 2.0, 1.5, 1.0]);
        img.set_pixel(1, 0, [-0.5, -0.01, 0.0, 1.0]);
        img.set_pixel(2, 0, [f32::NAN, 0.5, 0.5, 1.0]);
        let out = to_srgb_u8(&img, false).unwrap();
        assert_eq!(&out[0..3], &[255, 255, 255]);
        assert_eq!(&out[3..6], &[0, 0, 0]);
        // NaN lands somewhere in range rather than tearing the encode.
        assert!(out.len() == 9);
    }

    /// The conversion runs a row per task; every sample must still land
    /// where the one-pixel-at-a-time loop put it, with and without alpha,
    /// at a width no thread count divides, and at one pixel and none.
    #[test]
    fn row_parallel_conversion_matches_the_pixel_order() {
        for (w, h) in [(37usize, 23usize), (1, 1), (0, 0), (5, 0)] {
            let mut img = ImageBuf::new(w, h);
            for (i, v) in img.data.iter_mut().enumerate() {
                *v = ((i * 7919) % 1201) as f32 / 1000.0 - 0.1;
            }
            for alpha in [false, true] {
                let mut expected = Vec::new();
                for px in img.data.chunks_exact(4) {
                    expected.extend(px[..3].iter().map(|v| srgb_u8(*v)));
                    if alpha {
                        expected.push((px[3].clamp(0.0, 1.0) * 255.0 + 0.5) as u8);
                    }
                }
                assert_eq!(to_srgb_u8(&img, alpha).unwrap(), expected, "{w}x{h}, alpha {alpha}");
            }
        }
    }

    /// WP35's documented CMM failure mode: sRGB-class curves breaking
    /// continuity or monotonicity exactly at the linear-to-power segment
    /// boundary. Heeler hand-codes this curve here, in the engine, and
    /// in the GPU shader; this pins the io copy at its junctions.
    #[test]
    fn srgb_transfer_is_continuous_and_monotone_at_the_segment_boundary() {
        // Continuity across each junction: the two segment formulas must
        // agree to float noise where they meet.
        let e = 1e-6f32;
        assert!((srgb_to_linear(0.04045 - e) - srgb_to_linear(0.04045 + e)).abs() < 1e-5);
        assert!((linear_to_srgb(0.0031308 - e * e) - linear_to_srgb(0.0031308 + e * e)).abs() < 1e-5);
        // Monotone through a dense sweep concentrated near the junctions.
        let mut prev = -1.0f32;
        for i in 0..=10_000 {
            let x = i as f32 / 10_000.0 * 0.1; // the bottom tenth, where the seam lives
            let y = srgb_to_linear(x);
            assert!(y >= prev, "decode dipped at {x}");
            prev = y;
        }
        let mut prev = -1.0f32;
        for i in 0..=10_000 {
            let x = i as f32 / 10_000.0 * 0.01;
            let y = linear_to_srgb(x);
            assert!(y >= prev, "encode dipped at {x}");
            prev = y;
        }
    }

    /// A node rendered on its own is already display-referred, so the
    /// raw encoder must not touch the values: 0.5 in the buffer is byte
    /// 128, where encode_png would hand back 188 and the layer would
    /// preview brighter than the engine's own composite.
    #[test]
    fn raw_png_keeps_the_buffer_values() {
        // Decoded with the image crate directly: decode_bytes would
        // apply its own sRGB-to-linear and mask the difference under
        // test.
        let buf = ImageBuf::filled(2, 2, [0.5, 0.25, 0.75, 0.5]);
        let raw = image::load_from_memory(&encode_png_raw(&buf).unwrap())
            .unwrap()
            .to_rgba8();
        let px = raw.get_pixel(0, 0).0;
        assert!((px[0] as i32 - 128).abs() <= 1, "red got {}", px[0]);
        assert!((px[3] as i32 - 128).abs() <= 1, "alpha got {}", px[3]);
        // The tagged encoder is the one that moves the value.
        let tagged = image::load_from_memory(&encode_png(&buf).unwrap())
            .unwrap()
            .to_rgba8();
        let tpx = tagged.get_pixel(0, 0).0;
        assert!(tpx[0] > 180, "encode_png should gamma-encode 0.5, got {}", tpx[0]);
    }

    /// The whole point of tagging: a color-managed reader must find the
    /// exact profile bytes we embedded, in both formats.
    #[test]
    fn exports_carry_the_srgb_profile() {
        use image::ImageDecoder;
        let buf = {
            let mut b = ImageBuf::filled(4, 4, [0.2, 0.4, 0.6, 1.0]);
            b.data[0] = 0.9;
            b
        };
        let png = encode_png(&buf).unwrap();
        let mut dec = image::codecs::png::PngDecoder::new(Cursor::new(&png)).unwrap();
        assert_eq!(
            dec.icc_profile().unwrap().as_deref(),
            Some(icc::srgb_profile()),
            "PNG iCCP round-trips the profile"
        );
        let jpg = encode_jpeg(&buf, 90).unwrap();
        let mut dec = image::codecs::jpeg::JpegDecoder::new(Cursor::new(&jpg)).unwrap();
        assert_eq!(
            dec.icc_profile().unwrap().as_deref(),
            Some(icc::srgb_profile()),
            "JPEG APP2 round-trips the profile"
        );
    }

    #[test]
    fn srgb_transfer_matches_reference_values() {
        assert!((srgb_to_linear(0.0) - 0.0).abs() < EPS);
        assert!((srgb_to_linear(1.0) - 1.0).abs() < EPS);
        assert!((srgb_to_linear(0.5) - 0.21404114).abs() < EPS);
        assert!((linear_to_srgb(0.21404114) - 0.5).abs() < EPS);
    }

    /// WebP round-trips through the image crate's decoder: right
    /// dimensions, alpha kept, and visibly the same picture (lossy, so
    /// close rather than equal).
    #[test]
    fn webp_encodes_and_reads_back() {
        let img = ImageBuf::filled(8, 6, [0.5, 0.25, 0.1, 1.0]);
        let bytes = encode_webp(&img, 90).unwrap();
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WEBP");
        let back = image::load_from_memory(&bytes).unwrap().to_rgba8();
        assert_eq!((back.width(), back.height()), (8, 6));
        let px = back.get_pixel(4, 3);
        let want = (linear_to_srgb(0.5) * 255.0 + 0.5) as i32;
        assert!((px[0] as i32 - want).abs() < 8, "lossy but recognizably the same: {} vs {want}", px[0]);
        assert_eq!(px[3], 255);
    }

    /// The 16-bit PNG is sixteen bits where it counts: a value between
    /// two 8-bit steps survives, and the profile rides along exactly as
    /// it does in the 8-bit file.
    #[test]
    fn png16_is_actually_sixteen_bits_and_tagged() {
        use image::ImageDecoder;
        let img = ImageBuf::filled(4, 2, [0.25, 0.501, 0.75, 1.0]);
        let bytes = encode_png16(&img).unwrap();

        let mut dec = image::codecs::png::PngDecoder::new(Cursor::new(&bytes)).unwrap();
        assert_eq!(
            dec.icc_profile().unwrap().as_deref(),
            Some(icc::srgb_profile()),
            "PNG16 iCCP round-trips the profile"
        );
        let decoded = image::load_from_memory(&bytes).unwrap().to_rgba16();
        let g = decoded.get_pixel(0, 0)[1];
        let want = (linear_to_srgb(0.501) * 65535.0).round() as u16;
        assert_eq!(g, want);
        let g8 = (linear_to_srgb(0.501) * 255.0 + 0.5) as u8;
        assert_ne!(g, (g8 as u16) * 257, "the 8-bit answer would be {g8}");
    }

    #[test]
    fn srgb_round_trip_is_identity() {
        for i in 0..=100 {
            let v = i as f32 / 100.0;
            assert!((linear_to_srgb(srgb_to_linear(v)) - v).abs() < EPS);
        }
    }

    fn gradient(w: usize, h: usize) -> ImageBuf {
        let mut buf = ImageBuf::new(w, h);
        for y in 0..h {
            for x in 0..w {
                let v = srgb_to_linear(x as f32 / (w - 1) as f32);
                buf.set_pixel(x, y, [v, v * 0.5, 1.0 - v, 1.0]);
            }
        }
        buf
    }

    /// The turning decode is decode-then-turn without the second frame:
    /// the same pixels for every orientation, on a frame that is not
    /// square, through an 8-bit JPEG (untagged sRGB ingest) and a 16-bit
    /// PNG with alpha (tagged, so the ICC path runs too).
    #[test]
    fn a_decode_turned_as_it_converts_is_the_decode_turned_after() {
        let mut img = ImageBuf::new(7, 5);
        for (i, px) in img.data.chunks_exact_mut(4).enumerate() {
            let (x, y) = ((i % 7) as f32, (i / 7) as f32);
            px.copy_from_slice(&[x / 7.0, y / 5.0, (x + y) / 12.0, 0.25 + x / 14.0]);
        }
        for bytes in [encode_jpeg(&img, 95).unwrap(), encode_png16(&img).unwrap()] {
            for orientation in 0..=9u16 {
                let turned = decode_bytes_oriented(&bytes, orientation).unwrap();
                let after = apply_orientation(decode_bytes(&bytes).unwrap(), orientation);
                assert_eq!((turned.width, turned.height), (after.width, after.height), "orientation {orientation}");
                assert_eq!(turned.data, after.data, "orientation {orientation}");
            }
        }
    }

    #[test]
    fn orientation_rotations_map_pixels_correctly() {
        // 2x1 image: red then green.
        let mut img = ImageBuf::new(2, 1);
        img.set_pixel(0, 0, [1.0, 0.0, 0.0, 1.0]);
        img.set_pixel(1, 0, [0.0, 1.0, 0.0, 1.0]);

        // Orientation 6 (rotate 90 CW): becomes 1x2, red on top.
        let cw = apply_orientation(img.clone(), 6);
        assert_eq!((cw.width, cw.height), (1, 2));
        assert_eq!(cw.pixel(0, 0)[0], 1.0, "red rotates to the top");
        assert_eq!(cw.pixel(0, 1)[1], 1.0, "green rotates to the bottom");

        // Orientation 8 (rotate 90 CCW): red at the bottom.
        let ccw = apply_orientation(img.clone(), 8);
        assert_eq!((ccw.width, ccw.height), (1, 2));
        assert_eq!(ccw.pixel(0, 1)[0], 1.0);

        // Orientation 3 (180): order flips.
        let flip = apply_orientation(img.clone(), 3);
        assert_eq!((flip.width, flip.height), (2, 1));
        assert_eq!(flip.pixel(0, 0)[1], 1.0);

        // Orientation 1 and out-of-range values are identity.
        assert_eq!(apply_orientation(img.clone(), 1), img);
        assert_eq!(apply_orientation(img.clone(), 0), img);
        assert_eq!(apply_orientation(img.clone(), 9), img);
    }

    /// A phone JPEG: pixels stored unrotated, an APP1 EXIF segment
    /// saying which way the camera was held. Every decode path must
    /// stand it upright; iPhone shots came in sideways and upside down
    /// before this was applied to plain files.
    #[test]
    fn scene_linear_jpegs_preserve_icc_and_every_exif_orientation() {
        let dir = tempfile::tempdir().unwrap();
        for orientation in 2..=8 {
            let bytes = std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("tests/fixtures/stack-orientation-{orientation}.jpg"))).unwrap();
            let path = dir.path().join("oriented.jpg");
            std::fs::write(&path, &bytes).unwrap();
            let want = apply_orientation(decode_bytes(&bytes).unwrap(), orientation);
            let got = decode_any_scene_linear(&path, RawSourceOpts::default()).unwrap();
            assert_eq!((got.width, got.height), (want.width, want.height));
            for (a, b) in got.data.iter().zip(&want.data) { assert!((a - b).abs() < 0.015, "orientation {orientation}: {a} != {b}"); }
        }
    }

    /// decode_rows_with's photograph, made a few rows at a time, is
    /// decode_any_with's to the bit: JPEGs in every EXIF turn, CMYK, gray
    /// and progressive; 8 and 16-bit PNGs and TIFFs with an alpha; WebPs;
    /// and on macOS a HEIC.
    #[test]
    fn a_photographs_rows_made_on_demand_are_its_decode() {
        let dir = tempfile::tempdir().unwrap();
        let fixture = |name: &str| std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name)).unwrap();
        let mut files: Vec<(String, Vec<u8>)> = (2..=8).map(|o| (format!("o{o}.jpg"), fixture(&format!("stack-orientation-{o}.jpg")))).collect();
        for name in ["stack-cmyk.jpg", "stack-gray.jpg", "stack-progressive.jpg", "dpi-alpha.webp"] {
            files.push((name.to_string(), fixture(name)));
        }
        let mut img = ImageBuf::new(37, 23);
        for (i, px) in img.data.chunks_exact_mut(4).enumerate() {
            let (x, y) = ((i % 37) as f32 / 37.0, (i / 37) as f32 / 23.0);
            px.copy_from_slice(&[x, 0.5 * y + 0.2, 1.0 - x * y, 0.4 + 0.6 * y]);
        }
        files.push(("a.png".into(), encode_png(&img).unwrap()));
        files.push(("b.png".into(), encode_png16(&img).unwrap()));
        files.push(("a.tif".into(), encode_tiff16_export(&img, Default::default()).unwrap()));
        files.push(("a.webp".into(), encode_webp(&img, 80).unwrap()));
        #[cfg(target_os = "macos")]
        {
            let png = dir.path().join("for-heic.png");
            std::fs::write(&png, encode_png(&img).unwrap()).unwrap();
            let heic = dir.path().join("a.heic");
            let made = std::process::Command::new("sips").args(["-s", "format", "heic"]).arg(&png).arg("--out").arg(&heic).output();
            if made.is_ok_and(|o| o.status.success()) {
                files.push(("a.heic".into(), std::fs::read(&heic).unwrap()));
            }
        }
        for (name, bytes) in files {
            let path = dir.path().join(&name);
            std::fs::write(&path, &bytes).unwrap();
            let whole = decode_any_with(&path, RawSourceOpts::default()).unwrap();
            let rows = decode_rows_with(&path, RawSourceOpts::default()).unwrap().unwrap_or_else(|| panic!("{name}: no rows on demand"));
            assert_eq!(rows.size(), (whole.width, whole.height), "{name}: size");
            let mut made = Vec::new();
            for y in (0..whole.height).step_by(5) {
                made.extend(rows.rows(y, (y + 5).min(whole.height)).unwrap().data);
            }
            assert!(made.iter().zip(&whole.data).all(|(a, b)| a.to_bits() == b.to_bits()) && made.len() == whole.data.len(), "{name}: rows differ from the decode");
            assert!(rows.bytes() < whole.data.len() * 4, "{name}: keeps less than the decode");
        }
    }

    #[test]
    fn plain_jpegs_stand_up_to_their_exif_orientation() {
        // Left half red, right half green; big blocks survive JPEG.
        let mut img = ImageBuf::new(16, 8);
        for y in 0..8 {
            for x in 0..16 {
                img.set_pixel(x, y, if x < 8 { [1.0, 0.0, 0.0, 1.0] } else { [0.0, 1.0, 0.0, 1.0] });
            }
        }
        let plain = encode_jpeg(&img, 95).unwrap();

        // Splice an APP1 after SOI: EXIF TIFF, IFD0, orientation 6.
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"Exif\0\0");
        tiff.extend_from_slice(b"II");
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes()); // SHORT
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&6u16.to_le_bytes()); // rotate 90 CW
        tiff.extend_from_slice(&[0, 0]);
        tiff.extend_from_slice(&0u32.to_le_bytes());
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE1];
        jpeg.extend_from_slice(&((tiff.len() + 2) as u16).to_be_bytes());
        jpeg.extend_from_slice(&tiff);
        jpeg.extend_from_slice(&plain[2..]);

        assert_eq!(media_orientation(&jpeg), 6);

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("phone.jpg");
        std::fs::write(&path, &jpeg).unwrap();

        for decoded in [
            decode_any_with(&path, RawSourceOpts::default()).unwrap(),
            decode_preview(&path).unwrap(),
            decode_thumbnail(&path).unwrap(),
        ] {
            assert_eq!((decoded.width, decoded.height), (8, 16), "90 CW swaps the frame");
            assert!(decoded.pixel(4, 2)[0] > 0.5, "red rotates to the top");
            assert!(decoded.pixel(4, 13)[1] > 0.5, "green rotates to the bottom");
        }
    }

    /// The status bar shows what source_dimensions returns as "the size
    /// of the photograph": header dims, stood upright by the EXIF
    /// orientation exactly the way the decode paths stand the pixels up.
    #[test]
    fn source_dimensions_read_headers_and_stand_upright() {
        let img = ImageBuf::filled(16, 8, [0.5, 0.5, 0.5, 1.0]);
        let plain = encode_jpeg(&img, 90).unwrap();
        assert_eq!(source_dimensions(&plain), Some((16, 8)));

        // Same pixels, EXIF orientation 6 (rotate 90 CW): the photograph
        // is a portrait, whatever the stored rows say.
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"Exif\0\0");
        tiff.extend_from_slice(b"II");
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&6u16.to_le_bytes());
        tiff.extend_from_slice(&[0, 0]);
        tiff.extend_from_slice(&0u32.to_le_bytes());
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE1];
        jpeg.extend_from_slice(&((tiff.len() + 2) as u16).to_be_bytes());
        jpeg.extend_from_slice(&tiff);
        jpeg.extend_from_slice(&plain[2..]);
        assert_eq!(source_dimensions(&jpeg), Some((8, 16)));

        assert_eq!(source_dimensions(&[0u8, 1, 2, 3]), None);
    }

    /// An RW2: Panasonic's magic (85 where TIFF says 42), no standard
    /// size tags at all, and the frame declared only as sensor crop
    /// borders. The owner's P1456969.RW2 read as no size at all; the
    /// borders are where 6000x4000 actually lives.
    #[test]
    fn source_dimensions_read_rw2_sensor_borders() {
        let mut rw2 = Vec::new();
        rw2.extend_from_slice(b"II");
        rw2.extend_from_slice(&85u16.to_le_bytes());
        rw2.extend_from_slice(&8u32.to_le_bytes());
        rw2.extend_from_slice(&4u16.to_le_bytes()); // four entries
        for (tag, v) in [(0x0004u16, 4u16), (0x0005, 8), (0x0006, 3004), (0x0007, 4008)] {
            rw2.extend_from_slice(&tag.to_le_bytes());
            rw2.extend_from_slice(&3u16.to_le_bytes()); // SHORT
            rw2.extend_from_slice(&1u32.to_le_bytes());
            rw2.extend_from_slice(&v.to_le_bytes());
            rw2.extend_from_slice(&[0, 0]);
        }
        rw2.extend_from_slice(&0u32.to_le_bytes());
        assert_eq!(source_dimensions(&rw2), Some((4000, 3000)));
    }

    /// The admission probe reads a capped header prefix, not the whole
    /// file. Pinned with a budget that cannot hold the file: before the
    /// cap, the probe admitted every byte up front and refused here,
    /// even though the dimensions sit in the first kilobytes, and a
    /// stack or panorama paid that full read again at decode.
    #[test]
    fn a_paid_small_png_decode_covers_fixed_decoder_scratch() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("small.png");
        std::fs::write(&path, encode_png(&ImageBuf::filled(4, 4, [0.25, 0.25, 0.25, 1.0])).unwrap()).unwrap();
        let estimate = probe_memory(&path).unwrap().unwrap();
        let paid = estimate.retained + estimate.workspace;
        let out = memory::with_budget(paid, || {
            let job = Job::admit(paid, "small PNG and decoder scratch").unwrap();
            job.worker(paid).run(|| decode_any(&path))
        }).unwrap();
        assert!((out.pixel(0, 0)[0] - 0.25).abs() < 0.02);
    }

    #[test]
    fn probe_memory_reads_headers_only_and_survives_a_tight_budget() {
        let dir = tempfile::tempdir().unwrap();
        let img = ImageBuf::filled(64, 32, [0.5, 0.5, 0.5, 1.0]);
        let mut bytes = encode_jpeg(&img, 90).unwrap();
        let file_len = 40 * 1024 * 1024;
        bytes.resize(file_len, 0); // decoders and the probe read the front
        let path = dir.path().join("padded.jpg");
        std::fs::write(&path, &bytes).unwrap();
        let estimate = heeler_engine::memory::with_budget(20 * 1024 * 1024, || {
            probe_memory(&path).unwrap()
        })
        .expect("header dims must fit a budget smaller than the file");
        assert_eq!((estimate.width, estimate.height), (64, 32));
        // The estimate still charges the true file size, prefix or not.
        assert_eq!(estimate.encoded, file_len);
    }

    /// A RAW developed for the Rec. 2020 working space keeps a color sRGB
    /// cannot hold, as Rec. 709 samples below zero, where the sRGB develop
    /// cuts it at zero; a color both hold comes out the same within the
    /// develop's 16 bits, and the kept rows are the whole decode to the bit.
    #[test]
    #[cfg(feature = "raw")]
    fn a_wide_develop_keeps_the_colors_past_srgb() {
        use heeler_rawdec::synthetic::{cfa_dng, Spec};
        if heeler_raw::LIBRAW_BUILT {
            // Built with the reference develop, a camera nobody verified
            // goes to it, and it writes sRGB alone.
            return;
        }
        // Gray everywhere (the shot's white), and a patch where the red
        // sites alone saw light: a red past sRGB.
        let px = |y: usize, x: usize| -> u16 {
            let (red, blue) = (y % 2 == 0 && x % 2 == 0, y % 2 == 1 && x % 2 == 1);
            if (40..56).contains(&x) && (8..32).contains(&y) {
                return if red { 5000 } else { 300 };
            }
            256 + if red { 960 } else if blue { 1240 } else { 2000 }
        };
        let bytes = cfa_dng(&Spec { tile: None, pixel: &px, ..Spec::default() });
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("red.dng");
        std::fs::write(&path, &bytes).unwrap();
        let narrow = decode_any_with(&path, RawSourceOpts::default()).unwrap();
        let wide_opts = RawSourceOpts { wide: true, ..RawSourceOpts::default() };
        let wide = decode_any_with(&path, wide_opts).unwrap();
        assert_eq!((wide.width, wide.height), (narrow.width, narrow.height));
        assert!(narrow.data.iter().all(|&v| v >= 0.0), "the sRGB develop floors at zero");
        let at = |img: &ImageBuf, x: usize, y: usize| img.pixel(x, y);
        let red = at(&wide, 48, 20);
        assert!(red[1].min(red[2]) < -0.01, "the wide develop keeps the red past sRGB: {red:?}");
        let cut = at(&narrow, 48, 20);
        assert!(cut[1].min(cut[2]) == 0.0, "the sRGB develop cuts it: {cut:?}, wide {red:?}");
        for (x, y) in [(8, 8), (20, 30), (30, 40)] {
            let (a, b) = (at(&wide, x, y), at(&narrow, x, y));
            for c in 0..3 {
                assert!((a[c] - b[c]).abs() < 2e-4, "gray at {x}, {y}: {a:?} against {b:?}");
            }
        }
        let kept = decode_rows_with(&path, wide_opts).unwrap().expect("a wide develop is kept as its samples");
        assert_eq!(kept.rows(0, wide.height).unwrap().data, wide.data, "the kept rows are the whole decode");
        let preview = decode_preview_with(&path, wide_opts).unwrap();
        assert!(preview.data.chunks_exact(4).any(|p| p[1].min(p[2]) < -0.01), "the preview develop is wide too");
    }

    /// A RAW larger than the prefix is sized from its front: its image
    /// data lies past the prefix, which the develop's parser refuses, so
    /// the front is padded with zero pages to the file's length rather
    /// than the whole file read to find a size in its first kilobytes.
    #[test]
    #[cfg(feature = "raw")]
    fn a_raw_larger_than_the_prefix_is_sized_from_its_front() {
        use heeler_rawdec::synthetic::{cfa_dng, Spec};
        let px = |y: usize, x: usize| ((x * 7 + y * 3) % 4000) as u16;
        let bytes = cfa_dng(&Spec { width: 2400, height: 2000, tile: None, pixel: &px, ..Spec::default() });
        assert!(bytes.len() > PROBE_PREFIX, "the fixture must run past the prefix");
        let front = &bytes[..PROBE_PREFIX];
        // The shipped develop's parser refuses the front alone (LibRaw,
        // in a build that has it, reads the header from it).
        if !heeler_raw::LIBRAW_BUILT {
            assert!(estimate_from(front, bytes.len(), true, true).unwrap().is_none(), "the front alone must miss");
        }
        let estimate = estimate_from_front(front, bytes.len()).unwrap().expect("sized from the padded front");
        let whole = estimate_from(&bytes, bytes.len(), true, false).unwrap().unwrap();
        assert_eq!((estimate.width, estimate.height, estimate.workspace, estimate.retained), (whole.width, whole.height, whole.workspace, whole.retained));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.dng");
        std::fs::write(&path, &bytes).unwrap();
        let probed = probe_memory(&path).unwrap().unwrap();
        assert_eq!((probed.width, probed.height, probed.encoded), (whole.width, whole.height, bytes.len()));
    }

    /// A TIFF whose directory sits past the prefix is the prefix's miss:
    /// the probe falls back to a full read and still answers. Built by
    /// hand, since heeler's own writer now leads with the directory.
    #[test]
    fn probe_memory_falls_back_when_headers_live_past_the_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.tif");
        let bytes = tiff_with_directory_at_the_end(1200, 1200, PROBE_PREFIX);
        std::fs::write(&path, &bytes).unwrap();
        assert!(bytes.len() > PROBE_PREFIX);
        assert_eq!(source_dimensions(&bytes[..PROBE_PREFIX]), None, "the fixture must actually miss the prefix");
        assert_eq!(source_dimensions(&bytes), Some((1200, 1200)), "the fixture must read whole");
        let estimate = probe_memory(&path).unwrap().unwrap();
        assert_eq!((estimate.width, estimate.height), (1200, 1200));
        assert_eq!(estimate.encoded, bytes.len());
    }

    /// One 8-bit gray strip at offset 8, the directory after `gap` bytes.
    fn tiff_with_directory_at_the_end(w: u32, h: u32, gap: usize) -> Vec<u8> {
        let ifd_at = 8 + gap;
        let mut b = Vec::with_capacity(ifd_at + 2 + 9 * 12 + 4);
        b.extend_from_slice(b"II");
        b.extend_from_slice(&42u16.to_le_bytes());
        b.extend_from_slice(&(ifd_at as u32).to_le_bytes());
        b.resize(ifd_at, 0);
        const SHORT: u16 = 3;
        const LONG: u16 = 4;
        let entries: [(u16, u16, u32); 9] = [
            (256, LONG, w), (257, LONG, h), (258, SHORT, 8), (259, SHORT, 1), (262, SHORT, 1),
            (273, LONG, 8), (277, SHORT, 1), (278, LONG, h), (279, LONG, w * h),
        ];
        b.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        for (tag, kind, value) in entries {
            b.extend_from_slice(&tag.to_le_bytes());
            b.extend_from_slice(&kind.to_le_bytes());
            b.extend_from_slice(&1u32.to_le_bytes());
            if kind == SHORT {
                b.extend_from_slice(&(value as u16).to_le_bytes());
                b.extend_from_slice(&[0, 0]);
            } else {
                b.extend_from_slice(&value.to_le_bytes());
            }
        }
        b.extend_from_slice(&0u32.to_le_bytes());
        b
    }

    /// Heeler's own TIFFs lead with the directory, so a stack or
    /// panorama of heeler exports probes from the prefix like a JPEG.
    #[test]
    fn a_heeler_tiff_probes_from_its_prefix() {
        let bytes = encode_tiff16_export(&ImageBuf::filled(1200, 1200, [0.25; 4]), crate::TiffExportOptions { exif: None, ..Default::default() }).unwrap();
        assert!(bytes.len() > PROBE_PREFIX);
        assert_eq!(source_dimensions(&bytes[..PROBE_PREFIX]), Some((1200, 1200)));
    }

    /// A RAW's first directory is often its thumbnail, so a prefix that
    /// the develop cannot read yields no estimate at all (the probe goes on to
    /// the whole file) rather than the thumbnail's size.
    #[test]
    fn a_raw_prefix_answers_through_the_develop_or_not_at_all() {
        let tiff = encode_tiff16_export(&ImageBuf::filled(64, 32, [0.25; 4]), crate::TiffExportOptions { exif: None, ..Default::default() }).unwrap();
        assert_eq!(source_dimensions(&tiff), Some((64, 32)), "the fixture must read as a TIFF");
        // Not a RAW the develop knows: with the feature on it refuses,
        // with it off there is no develop. Either way the standard reader's answer
        // is withheld on a prefix and given on the whole file.
        assert!(estimate_from(&tiff, tiff.len(), true, true).unwrap().is_none());
        let whole = estimate_from(&tiff, tiff.len(), true, false).unwrap().unwrap();
        assert_eq!((whole.width, whole.height), (64, 32));
        // Not a RAW extension: the prefix answers as before.
        let plain = estimate_from(&tiff, tiff.len(), false, true).unwrap().unwrap();
        assert_eq!((plain.width, plain.height), (64, 32));
    }

    /// Stack and panorama discovery probe members that may have been moved
    /// away: a vanished file is an unknown, not an error, so the set is
    /// still discovered with the member listed as missing.
    #[test]
    fn probe_memory_treats_a_vanished_file_as_unknown() {
        let dir = tempfile::tempdir().unwrap();
        let gone = dir.path().join("gone.png");
        assert!(probe_memory(&gone).unwrap().is_none());
    }

    #[test]
    fn decode_thumbnail_reads_standard_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.png");
        std::fs::write(&path, encode_png(&gradient(16, 8)).unwrap()).unwrap();
        let img = decode_thumbnail(&path).unwrap();
        assert_eq!((img.width, img.height), (16, 8));
        // Same pixels as the develop-quality decode for non-RAW files.
        let full = decode_any(&path).unwrap();
        assert_eq!(img, full);
    }

    #[test]
    fn a_gray8_plane_round_trips_byte_for_byte() {
        let (w, h) = (37usize, 11usize);
        let data: Vec<u8> = (0..w * h).map(|i| (i * 7 % 256) as u8).collect();
        let bytes = encode_png_gray8(&data, w, h).unwrap();
        let (bw, bh, back) = decode_png_gray8(&bytes).unwrap();
        assert_eq!((bw, bh), (w, h));
        assert_eq!(back, data);
    }

    #[test]
    fn png_round_trip_preserves_pixels_within_8bit_tolerance() {
        let original = gradient(16, 8);
        let bytes = encode_png(&original).unwrap();
        let decoded = decode_bytes(&bytes).unwrap();
        assert_eq!(decoded.width, 16);
        assert_eq!(decoded.height, 8);
        for i in 0..original.data.len() {
            assert!(
                (original.data[i] - decoded.data[i]).abs() < 0.01,
                "channel {i}: {} vs {}",
                original.data[i],
                decoded.data[i]
            );
        }
    }

    #[test]
    fn png_preserves_alpha() {
        let mut buf = ImageBuf::filled(2, 2, [0.5, 0.5, 0.5, 1.0]);
        buf.set_pixel(1, 1, [0.5, 0.5, 0.5, 0.25]);
        let decoded = decode_bytes(&encode_png(&buf).unwrap()).unwrap();
        assert!((decoded.pixel(1, 1)[3] - 0.25).abs() < 0.01);
        assert!((decoded.pixel(0, 0)[3] - 1.0).abs() < 0.01);
    }

    #[test]
    fn jpeg_encodes_and_decodes_with_correct_dimensions() {
        let original = gradient(32, 16);
        let bytes = encode_jpeg(&original, 90).unwrap();
        assert_eq!(detect_format(&bytes), Some(ImageFormat::Jpeg));
        let decoded = decode_bytes(&bytes).unwrap();
        assert_eq!(decoded.width, 32);
        assert_eq!(decoded.height, 16);
        // Lossy codec: loose tolerance, mid-gradient sample.
        let a = original.pixel(16, 8);
        let b = decoded.pixel(16, 8);
        assert!((a[0] - b[0]).abs() < 0.06);
    }

    #[test]
    fn garbage_bytes_error_cleanly() {
        assert!(decode_bytes(&[0x00, 0x01, 0x02, 0x03]).is_err());
    }
}


#[cfg(test)]
mod srgb_table_tests {
    use super::*;

    /// The table is the arithmetic, exactly: every f32 from 0 up to 1.0
    /// (a billion bit patterns, split over the cores) encodes to the
    /// same code both ways, so no exported or previewed pixel moves.
    #[test]
    fn the_srgb_table_matches_the_transfer_for_every_float_below_one() {
        let end = 1.0f32.to_bits();
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4) as u32;
        let chunk = end.div_ceil(threads);
        let bad: u64 = std::thread::scope(|s| {
            (0..threads)
                .map(|t| {
                    s.spawn(move || {
                        let (a, b) = (t * chunk, ((t + 1) * chunk).min(end));
                        (a..b).filter(|&bits| srgb_u8(f32::from_bits(bits)) != srgb_u8_direct(f32::from_bits(bits))).count() as u64
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|h| h.join().unwrap())
                .sum()
        });
        assert_eq!(bad, 0, "bit patterns where the table and the transfer disagree");
    }

    /// And at and past the ends: zero, negatives, NaN, one, above one,
    /// infinity, the values a render can hand the encoder.
    #[test]
    fn the_srgb_table_matches_the_transfer_at_the_ends() {
        for v in [0.0f32, -0.0, -1e-9, -3.0, f32::NAN, f32::NEG_INFINITY, 1.0, 1.0000001, 1.5, 64.0, f32::INFINITY, f32::MIN_POSITIVE, 1e-40] {
            assert_eq!(srgb_u8(v), srgb_u8_direct(v), "{v}");
        }
    }
}

#[cfg(all(test, feature = "rawler"))]
mod review_rawler {
    #[test]
    #[ignore]
    fn real_phone_rawler_develop_is_rendered_and_upright() {
        let Some(list) = std::env::var_os("HEELER_PRORAW") else { return };
        for path in std::env::split_paths(&list).take(2) {
            let bytes = std::fs::read(&path).unwrap();
            let raw = super::decode_rawler(&path, &bytes).expect("real phone rawler decode");
            assert!(super::develop_looks_sane(&raw));
            let rendering = super::dng_gain::file_rendering(&bytes).unwrap();
            let mut oracle = raw.clone();
            super::dng_gain::render(&mut oracle, &rendering);
            let actual = super::as_the_file_renders(raw, &bytes);
            assert_eq!(actual.data, oracle.data);
            let orientation = super::raw_orientation(&bytes);
            assert_eq!(actual.width < actual.height, matches!(orientation, 5..=8));
            println!("{} rawler rendered {}x{} orientation {}", path.display(), actual.width, actual.height, orientation);
        }
    }
}
