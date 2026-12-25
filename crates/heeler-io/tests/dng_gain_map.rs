//! A linear DNG's OpcodeList2 GainMap reaches its scene-linear pixels:
//! the DNG Heeler writes, given a constant gain of two over the whole
//! image, decodes to twice the plain file's values. The develop used to
//! drop a linear DNG's OpcodeList2, so the gain the file requires was lost.
//! The shipped app's build only (raw without libraw), whose develop is
//! heeler-rawdec's: with libraw the reference develop answers instead.
//! A workspace run builds LibRaw into heeler-raw for its other members
//! whatever this crate asked for, which only LIBRAW_BUILT can tell.
//!   cargo test -p heeler-io --features raw --test dng_gain_map

#![cfg(all(feature = "raw", not(feature = "libraw")))]

use heeler_engine::ImageBuf;

/// `bytes` (a little-endian TIFF with one directory) with an OpcodeList2
/// holding one GainMap of gain `gain` over the whole `width` by `height`
/// image on its three planes, written as a new first directory.
fn with_constant_gain(mut bytes: Vec<u8>, width: u32, height: u32, gain: f32) -> Vec<u8> {
    let root = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let count = u16::from_le_bytes(bytes[root..root + 2].try_into().unwrap()) as usize;
    let mut entries: Vec<[u8; 12]> = bytes[root + 2..root + 2 + count * 12].chunks_exact(12).map(|e| e.try_into().unwrap()).collect();
    // One opcode: GainMap (9), version 1.3, no flags, 76 bytes of
    // parameters and one gain. Its area, plane 0 of 3 planes, pitches 1,
    // a grid of one point, spacing 1, origin 0, one map plane.
    let mut opcode = Vec::new();
    for value in [1u32, 9, 0x0103_0000, 0, 80, 0, 0, height, width, 0, 3, 1, 1, 1, 1] {
        opcode.extend_from_slice(&value.to_be_bytes());
    }
    for value in [1.0f64, 1.0, 0.0, 0.0] {
        opcode.extend_from_slice(&value.to_be_bytes());
    }
    opcode.extend_from_slice(&1u32.to_be_bytes());
    opcode.extend_from_slice(&gain.to_be_bytes());
    assert_eq!(opcode.len(), 100);
    let offset = bytes.len() as u32;
    bytes.extend_from_slice(&opcode);
    let mut entry = [0u8; 12];
    entry[..2].copy_from_slice(&51009u16.to_le_bytes());
    entry[2..4].copy_from_slice(&7u16.to_le_bytes());
    entry[4..8].copy_from_slice(&(opcode.len() as u32).to_le_bytes());
    entry[8..].copy_from_slice(&offset.to_le_bytes());
    entries.push(entry);
    entries.sort_by_key(|e| u16::from_le_bytes(e[..2].try_into().unwrap()));
    let new_root = bytes.len() as u32;
    bytes.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    for entry in entries {
        bytes.extend_from_slice(&entry);
    }
    bytes.extend_from_slice(&0u32.to_le_bytes());
    bytes[4..8].copy_from_slice(&new_root.to_le_bytes());
    bytes
}

#[test]
fn a_linear_dngs_gain_map_scales_its_scene_linear_pixels() {
    if heeler_raw::LIBRAW_BUILT {
        return;
    }
    let directory = tempfile::tempdir().unwrap();
    let source = ImageBuf::filled(32, 24, [0.1, 0.15, 0.2, 1.0]);
    let bytes = heeler_io::encode_dng(&source, None).unwrap();
    let plain = directory.path().join("plain.dng");
    let mapped = directory.path().join("mapped.dng");
    std::fs::write(&plain, &bytes).unwrap();
    std::fs::write(&mapped, with_constant_gain(bytes, 32, 24, 2.0)).unwrap();
    let plain = heeler_io::decode_any_scene_linear(&plain, heeler_io::RawSourceOpts::default()).unwrap();
    let mapped = heeler_io::decode_any_scene_linear(&mapped, heeler_io::RawSourceOpts::default()).unwrap();
    assert_eq!((plain.width, plain.height), (mapped.width, mapped.height));
    let mut largest = 0.0f32;
    for (before, after) in plain.data.chunks_exact(4).zip(mapped.data.chunks_exact(4)) {
        for channel in 0..3 {
            largest = largest.max((after[channel] - before[channel] * 2.0).abs());
        }
    }
    assert!(largest <= 1e-3, "the gain of two was not applied: largest error {largest}");
}

#[test]
fn a_tiled_linear_dngs_gain_map_reaches_row_streaming_and_matches_wide_space() {
    if heeler_raw::LIBRAW_BUILT {
        return;
    }
    let directory = tempfile::tempdir().unwrap();
    let (w, h) = (512usize, 512usize);
    let bytes = heeler_raw::linear_dng::synthetic_dng(w, h, 64, 64, 1, |y, x| {
        let step = ((x + y) % 64) as u16;
        [180 + step, 220 + step, 200 + step]
    });
    // The plain tiled DNG qualifies for LinearDng (and is smaller than the
    // decoded 16-bit buffer so keep_linear takes it on Apple Silicon).
    let plain_linear = heeler_raw::linear_dng::LinearDng::open(bytes.clone(), heeler_raw::DevelopOpts::default())
        .unwrap()
        .expect("plain tiled linear DNG should be accepted by LinearDng");
    assert!(plain_linear.bytes() < w * h * 6, "plain file must be smaller than decoded samples to exercise keep_linear");

    let mapped_bytes = with_constant_gain(bytes.clone(), w as u32, h as u32, 2.0);
    // Adding an OpcodeList2 GainMap must decline LinearDng so the row-streaming
    // path falls through to heeler-rawdec and applies the gain.
    assert!(
        heeler_raw::linear_dng::LinearDng::open(mapped_bytes.clone(), heeler_raw::DevelopOpts::default())
            .unwrap()
            .is_none(),
        "tiled linear DNG with an OpcodeList2 GainMap must be declined by LinearDng"
    );

    let plain_path = directory.path().join("tiled-plain.dng");
    let mapped_path = directory.path().join("tiled-mapped.dng");
    std::fs::write(&plain_path, &bytes).unwrap();
    std::fs::write(&mapped_path, &mapped_bytes).unwrap();

    let narrow = heeler_io::RawSourceOpts::default();
    let wide = heeler_io::RawSourceOpts { wide: true, ..narrow };
    let plain_rows = heeler_io::decode_rows_with(&plain_path, narrow).unwrap().expect("kept develop").rows(0, h).unwrap();
    let mapped_rows = heeler_io::decode_rows_with(&mapped_path, narrow).unwrap().expect("kept develop").rows(0, h).unwrap();
    let mapped_wide = heeler_io::decode_rows_with(&mapped_path, wide).unwrap().expect("kept develop").rows(0, h).unwrap();
    let mapped_whole = heeler_io::decode_any_scene_linear(&mapped_path, narrow).unwrap();

    let mut gain_err = 0.0f32;
    let mut wide_err = 0.0f32;
    let mut whole_err = 0.0f32;
    for (((p, m), mw), full) in plain_rows
        .data
        .chunks_exact(4)
        .zip(mapped_rows.data.chunks_exact(4))
        .zip(mapped_wide.data.chunks_exact(4))
        .zip(mapped_whole.data.chunks_exact(4))
    {
        for c in 0..3 {
            gain_err = gain_err.max((m[c] - p[c] * 2.0).abs());
            wide_err = wide_err.max((m[c] - mw[c]).abs());
            whole_err = whole_err.max((m[c] - full[c]).abs());
        }
    }
    assert!(gain_err <= 1e-3, "tiled linear DNG gain of two was not applied in row streaming: max error {gain_err}");
    assert!(wide_err <= 1e-3, "Rec. 709 and Rec. 2020 row streaming diverged: max error {wide_err}");
    assert!(whole_err <= 1e-4, "row streaming and whole-frame decode diverged: max error {whole_err}");
}
