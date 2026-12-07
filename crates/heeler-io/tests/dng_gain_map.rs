//! A linear DNG's OpcodeList2 GainMap reaches its scene-linear pixels:
//! the DNG Heeler writes, given a constant gain of two over the whole
//! image, decodes to twice the plain file's values. The develop used to
//! drop a linear DNG's OpcodeList2, so the gain the file requires was lost.
//! The shipped app's build only (raw without libraw), whose develop is
//! heeler-rawdec's: with libraw the reference develop answers instead.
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
